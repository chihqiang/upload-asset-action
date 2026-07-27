import * as core from '@actions/core';
import { glob } from 'glob';
import { info, warning } from './log';

/**
 * File collector with glob pattern expansion support.
 */
export class Collector {
  /** Collect all files that need to be uploaded */
  async collect(): Promise<string[]> {
    // List files from input and environment variables
    const filesInput = core.getInput('files');
    const envFiles = process.env.GOBUILD_FILES?.split(/\s+/).filter(f => f.trim()) || [];
    const inputFiles = filesInput.split(/\s+/).filter(f => f.trim() !== '');
    const allFiles = [...inputFiles, ...envFiles];

    if (envFiles.length > 0) {
      info(`Additional files from GOBUILD_FILES: ${envFiles.join(', ')}`);
    }

    return this.expandGlob(allFiles);
  }

  /** Check if the pattern contains glob wildcards */
  private isGlob(pattern: string): boolean {
    return pattern.includes('*') || pattern.includes('?') || pattern.includes('[');
  }

  /** Expand glob patterns into file list (with deduplication) */
  private async expandGlob(patterns: string[]): Promise<string[]> {
    const files: string[] = [];
    const seen = new Set<string>();

    for (const pattern of patterns) {
      if (this.isGlob(pattern)) {
        const matches = await glob(pattern, { nodir: true });
        if (matches.length === 0) {
          warning(`Glob pattern "${pattern}" matched no files`);
        } else {
          info(`Glob "${pattern}" matched ${matches.length} file(s): ${matches.join(', ')}`);
          for (const file of matches) {
            if (!seen.has(file)) {
              seen.add(file);
              files.push(file);
            }
          }
        }
      } else {
        // Add non-glob paths directly
        if (!seen.has(pattern)) {
          seen.add(pattern);
          files.push(pattern);
        }
      }
    }
    return files;
  }
}
