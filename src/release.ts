import * as core from '@actions/core';
import { GitHub } from '@actions/github/lib/utils';
import fs from 'fs';
import path from 'path';
import { info, warning, error, success, step } from './log';

export interface Asset {
  name: string;
  browser_download_url: string;
}

/**
 * Release 管理，负责目标仓库的 tag 创建、release 创建、文件上传
 */
export class Release {
  private octokit: InstanceType<typeof GitHub>;
  private owner: string;
  private repoName: string;
  private tag: string;
  private releaseId!: number;
  /** 上传成功后是否需要 publish release */
  private needsPublish = false;

  constructor(octokit: InstanceType<typeof GitHub>, owner: string, repoName: string, tag: string) {
    this.octokit = octokit;
    this.owner = owner;
    this.repoName = repoName;
    this.tag = tag;
  }

  /**
   * 确保 release 存在，且处于可上传的 draft 状态：
   * 1. 按 tag 查找已有 release
   * 2a. 已有 release 且是 draft → 可直接上传
   * 2b. 已有 release 但已发布 → 尝试转成 draft
   *     若因 immutable 失败 → 删除旧 release，重建为 draft
   * 3. 没有则先创建 tag，再以 draft 模式创建 release
   */
  async ensureRelease(releaseBody: string): Promise<number> {
    const existing = await this.getReleaseInfo();
    if (existing) {
      this.releaseId = existing.id;
      if (!existing.draft) {
        await this.tryConvertToDraft();
      }
      this.needsPublish = true;
    } else {
      await this.ensureTag();
      this.releaseId = await this.doCreate(releaseBody);
      this.needsPublish = true;
    }
    success(`Successfully obtained Release ID ${this.releaseId}`);
    return this.releaseId;
  }

  /**
   * 尝试将已发布的 release 转回 draft
   * 如果 release 是 immutable（不可变），抛出清晰错误，不做破坏性操作
   */
  private async tryConvertToDraft(): Promise<void> {
    step('Converting existing release to draft for asset upload...');
    try {
      await this.octokit.rest.repos.updateRelease({
        owner: this.owner,
        repo: this.repoName,
        release_id: this.releaseId,
        draft: true,
      });
      warning('Converted existing release to draft temporarily');
    } catch (err: unknown) {
      const apiErr = err as {
        status?: number;
        message?: string;
      };
      const isImmutable =
        apiErr.status === 422 &&
        (apiErr.message?.toLowerCase().includes('immutable') ?? false);

      if (!isImmutable) {
        // 其他错误，继续抛出
        throw err;
      }

      // Immutable release — 不能自动修改，给出清晰指导
      throw new Error(
        `Release ${this.releaseId} for tag "${this.tag}" is immutable and cannot be modified via API. ` +
          `This action cannot upload assets to an existing immutable release. ` +
          `Please change your workflow to trigger on "push: tags" instead of "release: [published]", ` +
          `so this action creates the release from scratch. ` +
          `Alternatively, manually delete the existing release for tag "${this.tag}" and re-run.`,
      );
    }
  }

  /**
   * 发布 release（draft → published）
   * 若 tag 曾被 immutable release 使用导致 github API 拒绝发布，
   * 则降级为 warning，引导用户手动发布
   */
  async publishRelease(): Promise<void> {
    if (!this.needsPublish) return;
    step('Publishing release...');
    try {
      await this.octokit.rest.repos.updateRelease({
        owner: this.owner,
        repo: this.repoName,
        release_id: this.releaseId,
        draft: false,
      });
      success('Release published successfully!');
    } catch (err: unknown) {
      const apiErr = err as { status?: number; message?: string };
      // tag_name was used by an immutable release —— GitHub 永久限制
      if (
        apiErr.status === 422 &&
        (apiErr.message?.includes('tag_name was used by an immutable release') ?? false)
      ) {
        warning(
          `Assets uploaded to draft release ${this.releaseId}, but GitHub refuses ` +
            'to publish it because the tag was previously used by an immutable release.\n' +
            'Please go to the repository releases page and manually publish the draft.\n' +
            'To avoid this issue in future, trigger your workflow on "push: tags" ' +
            'instead of "release: [published]" so this action creates the release.\n' +
            `Draft release URL: https://github.com/${this.owner}/${this.repoName}/releases`,
        );
        return; // 不抛错，让 action 继续成功
      }
      // 其他错误照常抛出
      throw err;
    }
  }

  /** 并发上传所有文件，任一失败则终止 */
  async uploadAll(files: string[]): Promise<Asset[]> {
    const results = await Promise.allSettled(
      files.map(file => this.uploadAsset(file)),
    );

    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length > 0) {
      for (const f of failed) {
        const reason = (f as PromiseRejectedResult).reason;
        error(`Upload failed: ${reason?.message ?? reason}`);
      }
      core.setFailed(`${failed.length} file(s) failed to upload`);
      return [];
    }

    return (results as PromiseFulfilledResult<Asset>[]).map(r => r.value);
  }

  /**
   * 确保目标仓库存在该 tag
   * 目标仓库可能没有该 tag，需要基于默认分支的最新 commit 创建
   */
  private async ensureTag(): Promise<void> {
    // 先检查 tag 是否已存在
    try {
      await this.octokit.rest.git.getRef({
        owner: this.owner,
        repo: this.repoName,
        ref: `tags/${this.tag}`,
      });
      info(`Tag "${this.tag}" already exists on ${this.owner}/${this.repoName}`);
      return;
    } catch (err: unknown) {
      const httpError = err as { status?: number };
      if (httpError.status !== 404) {
        throw new Error(`检查 tag 失败: ${(err as Error)?.message ?? err}`);
      }
    }

    // 取目标仓库默认分支的最新 commit 来打 tag
    step(`Creating tag "${this.tag}" on ${this.owner}/${this.repoName}...`);
    const { data: repo } = await this.octokit.rest.repos.get({
      owner: this.owner,
      repo: this.repoName,
    });
    const { data: ref } = await this.octokit.rest.git.getRef({
      owner: this.owner,
      repo: this.repoName,
      ref: `heads/${repo.default_branch}`,
    });
    await this.octokit.rest.git.createRef({
      owner: this.owner,
      repo: this.repoName,
      ref: `refs/tags/${this.tag}`,
      sha: ref.object.sha,
    });
    success(`Created tag "${this.tag}" on ${this.owner}/${this.repoName}`);
  }

  /** 按 tag 查找已有 release，返回 id 和 draft 状态 */
  private async getReleaseInfo(): Promise<{ id: number; draft: boolean } | null> {
    try {
      const response = await this.octokit.rest.repos.getReleaseByTag({
        owner: this.owner,
        repo: this.repoName,
        tag: this.tag,
      });
      info(`Found existing release with ID: ${response.data.id}`);
      return { id: response.data.id, draft: response.data.draft ?? false };
    } catch (err: unknown) {
      const httpError = err as { status?: number };
      if (httpError.status !== 404) {
        throw new Error(`获取 release 失败: ${(err as Error)?.message ?? err}`);
      }
      return null;
    }
  }

  /** 创建 release，以 draft 模式创建以防止 GitHub 的不可变 release 限制 */
  private async doCreate(releaseBody: string): Promise<number> {
    let body = releaseBody;
    if (!body) {
      step('Generating release notes...');
      const notes = await this.octokit.rest.repos.generateReleaseNotes({
        owner: this.owner,
        repo: this.repoName,
        tag_name: this.tag,
      });
      body = notes.data.body;
      info(`Generated release notes:\n${body}`);
    }

    step('Creating new release...');
    const response = await this.octokit.rest.repos.createRelease({
      owner: this.owner,
      repo: this.repoName,
      tag_name: this.tag,
      name: this.tag,
      body,
      draft: true,
      prerelease: false,
    });

    success(`Created release with ID: ${response.data.id}`);
    return response.data.id;
  }

  /** 上传单个文件，先清理同名 asset，失败时指数退避重试 */
  private async uploadAsset(filePath: string): Promise<Asset> {
    const baseName = path.basename(filePath);

    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    step(`Checking existing assets: ${baseName}`);

    // 查找同名 asset 并删除
    const assetsResponse = await this.octokit.rest.repos.listReleaseAssets({
      owner: this.owner,
      repo: this.repoName,
      release_id: this.releaseId,
    });

    const existingAsset = assetsResponse.data.find(asset => asset.name === baseName);

    if (existingAsset) {
      await this.octokit.rest.repos.deleteReleaseAsset({
        owner: this.owner,
        repo: this.repoName,
        asset_id: existingAsset.id,
      });
      success(`Deleted existing asset: ${baseName}`);
    }

    step(`Uploading file: ${filePath}`);
    const fileContent = fs.readFileSync(filePath);

    const uploadResponse = await this.withRetry(() =>
      this.octokit.rest.repos.uploadReleaseAsset({
        owner: this.owner,
        repo: this.repoName,
        release_id: this.releaseId,
        name: baseName,
        data: fileContent as unknown as string,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': fileContent.length,
        },
      }),
    );

    const asset = uploadResponse.data as Asset;
    success(`Upload successful: ${baseName}`);
    success(`Download URL: ${asset.browser_download_url}`);

    return asset;
  }

  /** 指数退避重试（1s → 2s → 4s），最多 3 次 */
  private async withRetry<T>(
    fn: () => Promise<T>,
    maxRetries = 3,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        if ((err as { status?: number })?.status === 422) {
          // 422 通常表示不可恢复的错误（如 immutable release），直接抛出不再重试
          throw new Error(
            `上传失败（不可恢复）: ${(err as Error)?.message ?? err}`,
          );
        }
        warning(
          `Upload failed (attempt ${attempt}/${maxRetries}): ${(err as Error)?.message ?? err}`,
        );
        if (attempt < maxRetries) {
          const delay = Math.pow(2, attempt - 1) * 1000;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }
    throw new Error(
      `上传失败，已重试 ${maxRetries} 次: ${(lastError as Error)?.message ?? lastError}`,
    );
  }
}
