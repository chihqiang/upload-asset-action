import * as core from '@actions/core';

// Logging utilities with unified output format
export const info = core.info;
export const warning = core.warning;
export const error = core.error;
export const success = (message: string) => core.info(`✅ ${message}`);
export const step = (message: string) => core.info(`🚀 ${message}`);
