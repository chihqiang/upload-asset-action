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
 * Release management: ensures a release in draft state, uploads assets, then publishes.
 * Uses draft-first approach to work around GitHub's immutable release restriction.
 */
export class Release {
  private octokit: InstanceType<typeof GitHub>;
  private owner: string;
  private repoName: string;
  private tag: string;
  private releaseId!: number;
  /** Whether the release needs to be published (draft → published) after upload */
  private needsPublish = false;
  /** Cached list of existing release assets, fetched once to avoid N+1 API calls */
  private existingAssets: any[] = [];

  constructor(octokit: InstanceType<typeof GitHub>, owner: string, repoName: string, tag: string) {
    this.octokit = octokit;
    this.owner = owner;
    this.repoName = repoName;
    this.tag = tag;
  }

  /**
   * Ensure a release exists and is in draft state for asset upload.
   *
   * Flow:
   * 1. Check immutable releases setting upfront (affects all paths)
   * 2. Look up existing release by tag
   * 3a. Found + draft → ready to upload
   * 3b. Found + published + immutable enabled → delete and recreate as draft
   * 3c. Found + published + immutable disabled → convert back to draft
   * 4. Not found → ensure tag exists, then create release as draft
   */
  async ensureRelease(releaseBody: string): Promise<number> {
    const immutableEnabled = await this.isImmutableReleasesEnabled();

    const existing = await this.getReleaseInfo();
    if (existing) {
      this.releaseId = existing.id;
      if (!existing.draft) {
        if (immutableEnabled) {
          await this.deleteAndRecreate(releaseBody);
        } else {
          await this.tryConvertToDraft();
        }
      }
      this.needsPublish = true;
    } else {
      await this.ensureTag();
      this.releaseId = await this.doCreate(releaseBody);
      this.needsPublish = true;
    }
    success(`Obtained Release ID ${this.releaseId}`);
    return this.releaseId;
  }

  /**
   * Check if immutable releases are enabled for this repository.
   * Uses GET /repos/{owner}/{repo}/immutable-releases endpoint.
   * Returns false if the setting is not enabled or if the API call fails.
   */
  private async isImmutableReleasesEnabled(): Promise<boolean> {
    try {
      const { data } = await this.octokit.request(
        'GET /repos/{owner}/{repo}/immutable-releases',
        { owner: this.owner, repo: this.repoName },
      );
      return data.enabled === true;
    } catch (err: unknown) {
      // 404 means the setting is not enabled; any other error (permission, network)
      // should not block the action — warn and continue
      const httpError = err as { status?: number; message?: string };
      if (httpError.status !== 404) {
        warning(
          `Unable to check immutable releases setting: ${httpError.message ?? err}. ` +
          'Proceeding without immutable release awareness.',
        );
      }
      return false;
    }
  }

  /**
   * Delete the existing published release and recreate as draft.
   * Used when immutable releases are enabled and the existing release
   * cannot be modified via the API.
   */
  private async deleteAndRecreate(releaseBody: string): Promise<void> {
    warning(
      `Release ${this.releaseId} for tag "${this.tag}" is immutable. ` +
      'Deleting and recreating as draft for asset upload...',
    );
    await this.octokit.rest.repos.deleteRelease({
      owner: this.owner,
      repo: this.repoName,
      release_id: this.releaseId,
    });
    success(`Deleted immutable release ${this.releaseId}`);

    // Tag already exists from the deleted release; create new draft
    this.releaseId = await this.doCreate(releaseBody);
    success(`Created new draft release ${this.releaseId} for tag "${this.tag}"`);
  }


  /**
   * Try to convert an existing published release back to draft.
   * On failure, the original API error propagates so callers can
   * inspect status/message for immutable-release handling.
   */
  private async tryConvertToDraft(): Promise<void> {
    step('Converting existing release to draft for asset upload...');
    await this.octokit.rest.repos.updateRelease({
      owner: this.owner,
      repo: this.repoName,
      release_id: this.releaseId,
      draft: true,
    });
    warning('Converted existing release to draft temporarily');
  }

  /**
   * Publish the release (draft → published).
   * If the tag was previously used by an immutable release, GitHub may refuse to publish.
   * In that case, fall back to warning and let the user publish manually.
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
        return;
      }
      throw err;
    }
  }

  /**
   * Upload all files concurrently. Returns successfully uploaded assets
   * even if some files fail (partial success). Reports all failures via core.setFailed.
   */
  async uploadAll(files: string[]): Promise<Asset[]> {
    // Pre-fetch existing assets once to avoid N+1 API calls
    const assetsResponse = await this.octokit.rest.repos.listReleaseAssets({
      owner: this.owner,
      repo: this.repoName,
      release_id: this.releaseId,
    });
    this.existingAssets = assetsResponse.data;

    const results = await Promise.allSettled(
      files.map(file => this.uploadAsset(file)),
    );

    const successes: Asset[] = [];
    const failures: string[] = [];

    for (const r of results) {
      if (r.status === 'fulfilled') {
        successes.push(r.value);
      } else {
        const reason = (r as PromiseRejectedResult).reason;
        failures.push(reason?.message ?? String(reason));
      }
    }

    if (failures.length > 0) {
      for (const msg of failures) {
        error(`Upload failed: ${msg}`);
      }
      core.setFailed(`${failures.length} file(s) failed to upload`);
    }

    return successes;
  }

  /**
   * Ensure the target repository has the tag. If not, create it
   * based on the latest commit of the default branch.
   */
  private async ensureTag(): Promise<void> {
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
        throw new Error(`Failed to check tag: ${(err as Error)?.message ?? err}`);
      }
    }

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

  /** Look up an existing release by tag; returns null if not found */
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
        throw new Error(`Failed to get release: ${(err as Error)?.message ?? err}`);
      }
      return null;
    }
  }

  /** Create a new release in draft mode (to avoid GitHub's immutable release restriction) */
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

  /** Upload a single file: delete existing asset with same name, then upload with retry */
  private async uploadAsset(filePath: string): Promise<Asset> {
    const baseName = path.basename(filePath);

    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    step(`Checking existing assets: ${baseName}`);

    // Use cached assets (fetched once in uploadAll)
    const existingAsset = this.existingAssets.find(
      (asset: any) => asset.name === baseName,
    );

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
      // Buffer (from readFileSync) is a valid ArrayBufferView and works
      // directly with Octokit's underlying request pipeline.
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

  /** Exponential backoff retry (1s → 2s → 4s), max 3 attempts. HTTP 422 is not retried. */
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
          throw new Error(
            `Upload failed (non-retriable HTTP 422): ${(err as Error)?.message ?? err}`,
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
      `Upload failed after ${maxRetries} retries: ${(lastError as Error)?.message ?? lastError}`,
    );
  }
}
