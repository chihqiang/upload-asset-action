import * as core from '@actions/core';
import * as github from '@actions/github';
import { info, error, warning, success } from './log';
import { Config, SkipError } from './config';
import { Collector } from './collector';
import { Release } from './release';

/**
 * Entry point: config → collect files → ensure release → upload assets → publish
 */
async function main(): Promise<void> {
  try {
    // 1. Read and validate configuration
    const config = new Config();
    config.validate();

    info(`GitHub Repository: ${config.repo}`);
    info(`Publish Tags: ${config.tag}`);

    config.validateEvent();

    // 2. Collect files to upload (glob expansion)
    const files = await new Collector().collect();
    if (files.length === 0) {
      core.setFailed('No files to upload');
      return;
    }

    info(`Total files to upload: ${files.length}`);

    // 3. Create or get existing release (in draft mode)
    const octokit = github.getOctokit(config.token);
    const [owner, repoName] = config.parseRepo();

    const release = new Release(octokit, owner, repoName, config.tag);
    const releaseId = await release.ensureRelease(config.releaseBody);
    core.setOutput('id', releaseId);

    // 4. Upload all files concurrently (returns partial results on failure)
    const assets = await release.uploadAll(files);

    if (assets.length > 0) {
      // 5. Set outputs for successful uploads
      const fileNames = assets.map(a => a.name);
      const downloadUrls = assets.map(a => a.browser_download_url);
      core.setOutput('files', fileNames.join('\n'));
      core.setOutput('download_urls', downloadUrls.join('\n'));
    }

    // 6. Publish release (draft → published). Always attempt even if some/few uploads failed,
    //    so the release doesn't get orphaned as a draft.
    await release.publishRelease();

    if (assets.length > 0) {
      success('All assets uploaded successfully!');
    } else {
      warning('Release was published but no assets were uploaded successfully');
    }
  } catch (err) {
    if (err instanceof SkipError) {
      warning(err.message);
      return;
    }
    const message = (err as Error)?.message ?? err;
    error(String(message));
    core.setFailed(String(message));
  }
}

main();
