// @ts-check
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sealBlindReview } from './blind-review.mjs';
import { atomicWriteJson, runAsync } from './proc.mjs';

const jobDir = process.argv[2];
if (!jobDir) process.exit(2);

try {
  const job = JSON.parse(await readFile(path.join(jobDir, 'job.json'), 'utf8'));
  const payload = {
    stage: 'blind',
    candidate: job.candidatePath,
    duration: job.duration,
    audio: job.hasAudio,
    audience: job.audience,
    sha256: job.sha256,
  };
  const response = await runAsync([job.peer.command, ...(job.peer.args ?? [])], {
    cwd: jobDir,
    input: JSON.stringify(payload),
    timeout: 15 * 60 * 1000,
    maxBuffer: 1 << 20,
  });
  if (response.status !== 0) {
    const tail = response.stderr.slice(-1000).trim();
    throw new Error('Reviewer exit ' + response.status + (tail ? ': ' + tail : ''));
  }
  const blind = JSON.parse(response.stdout.replace(/^﻿/, ''));
  await sealBlindReview(jobDir, job, { blind_report: blind, checks: blind?.checks }, true);
} catch (err) {
  await atomicWriteJson(path.join(jobDir, 'worker_error.json'), {
    reason: err.message,
    failedAt: new Date().toISOString(),
  }).catch(() => {});
  process.exitCode = 1;
}
