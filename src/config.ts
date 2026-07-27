import * as core from '@actions/core';
import { warning } from './log';

/**
 * Error indicating the action should exit gracefully (not a failure).
 * Used when the workflow event is a branch push (not a tag push).
 */
export class SkipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkipError';
  }
}

/**
 * Config reads and validates GitHub Actions inputs and environment variables.
 */
export class Config {
  readonly token: string;
  readonly tag: string;
  readonly repo: string;
  readonly releaseBody: string;
  readonly eventName: string;
  readonly ref: string;

  constructor() {
    this.token = core.getInput('token') || process.env.GITHUB_TOKEN || '';
    this.tag = core.getInput('tag') || process.env.GITHUB_REF_NAME || '';
    this.repo = core.getInput('repo') || process.env.GITHUB_REPOSITORY || '';
    this.releaseBody = core.getInput('release_body');
    this.eventName = process.env.GITHUB_EVENT_NAME || '';
    this.ref = process.env.GITHUB_REF || '';
  }

  /** Validate that a token is provided */
  validate(): void {
    if (!this.token) {
      throw new Error('GitHub token is required. Provide it via the "token" input or GITHUB_TOKEN environment variable');
    }
  }

  /** Validate event type — only supports "release" and tag pushes */
  validateEvent(): void {
    if (this.eventName !== 'release' && this.eventName !== 'push') {
      throw new Error(
        `This action must be triggered by a 'release' or 'push' event. Current event: ${this.eventName}`,
      );
    }

    if (this.eventName === 'push' && !this.ref.startsWith('refs/tags/')) {
      warning('Push event is not a tag push, skipping upload');
      throw new SkipError('Skipping upload: push event is not a tag push');
    }
  }

  /** Parse "owner/repo" format into a tuple */
  parseRepo(): [owner: string, repoName: string] {
    const parts = this.repo.split('/');
    if (parts.length !== 2) {
      throw new Error(`Invalid repo format: ${this.repo}, expected "owner/repo"`);
    }
    return parts as [string, string];
  }
}
