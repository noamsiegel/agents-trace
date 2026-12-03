import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CommandRunner, realRunner } from './runner.ts';

export type RepoVisibility = 'PUBLIC' | 'PRIVATE' | 'INTERNAL' | 'UNKNOWN';

export interface PrContext {
  number: number;
  baseRef: string;
  /** Tip of the base branch and the PR's head commit, as GitHub has them. The PR's commits are
   *  baseRefOid..headRefOid, independent of whatever the local checkout has checked out. */
  baseRefOid: string;
  headRefOid: string;
  visibility: RepoVisibility;
  nameWithOwner: string;
}

const NEW_MARKER = '🤖 agents-trace:';
const MARKER_PATTERN = /🤖 agents-trace:\s*https:\/\/gist\.github\.com\/(?:[^/\s]+\/)?([a-f0-9]+)/;


export class GhClient {
  constructor(private runner: CommandRunner = realRunner) {}

  async readPrContext(repoRoot: string, branch?: string): Promise<PrContext> {
    const fields = 'number,baseRefName,baseRefOid,headRefOid,headRepository';
    const args = branch ? ['pr', 'view', this.parsePrNumber(branch), '--json', fields] : ['pr', 'view', '--json', fields];
    const meta = await this.runner.run('gh', args, { cwd: repoRoot });
    if (meta.status !== 0) {
      throw new Error(branch ? `gh pr view ${this.parsePrNumber(branch)} failed: ${meta.stderr.trim()}` : `no PR for current branch (run with --pr <num>): ${meta.stderr.trim()}`);
    }

    const data = JSON.parse(meta.stdout) as { number: number; baseRefName: string; baseRefOid: string; headRefOid: string; headRepository?: { nameWithOwner?: string } };
    const repo = await this.readRepoVisibility(repoRoot, data.headRepository?.nameWithOwner ?? '');
    return {
      number: data.number,
      baseRef: data.baseRefName,
      baseRefOid: data.baseRefOid,
      headRefOid: data.headRefOid,
      ...repo,
    };
  }

  /** Visibility of `repo`, or of the repository `gh` resolves from `repoRoot` when `repo` is empty.
   *  A failed lookup reports `UNKNOWN`, which the posting plan refuses without `--public-ok`. */
  async readRepoVisibility(repoRoot: string, repo = ''): Promise<{ visibility: RepoVisibility; nameWithOwner: string }> {
    const args = repo ? ['repo', 'view', repo, '--json', 'visibility,nameWithOwner'] : ['repo', 'view', '--json', 'visibility,nameWithOwner'];
    const meta = await this.runner.run('gh', args, { cwd: repoRoot });
    const data = meta.status === 0 ? (JSON.parse(meta.stdout) as { visibility?: RepoVisibility; nameWithOwner?: string }) : null;
    return { visibility: data?.visibility ?? 'UNKNOWN', nameWithOwner: data?.nameWithOwner ?? repo };
  }

  async readPrBody(prNumber: number): Promise<string | null> {
    const view = await this.runner.run('gh', ['pr', 'view', String(prNumber), '--json', 'body']);
    if (view.status !== 0) return null;
    return (JSON.parse(view.stdout).body as string) ?? '';
  }

  async findAttachedAgentsTraceGist(prBody: string): Promise<string | null> {
    const m = prBody.match(MARKER_PATTERN);
    return m ? m[1]! : null;
  }

  async upsertAgentsTraceGist(gistId: string | null, content: string, description: string, public_ = false): Promise<{ id: string; url: string }> {
    const tmpDir = join(tmpdir(), 'agents-trace-' + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    const tmpFile = join(tmpDir, this.filenameFromDescription(description));
    writeFileSync(tmpFile, content);

    if (gistId) {
      const editOut = await this.runner.run('gh', ['gist', 'edit', gistId, '--filename', this.filenameFromDescription(description), tmpFile]);
      if (editOut.status === 0) {
        return { id: gistId, url: `https://gist.github.com/${gistId}` };
      }
    }

    // `gh gist create` defaults to secret. The CLI rejects `--secret` as an unknown flag,
    // so we only pass `--public` when explicitly requested.
    const gistArgs = ['gist', 'create'];
    if (public_) gistArgs.push('--public');
    gistArgs.push('--filename', this.filenameFromDescription(description), tmpFile);
    const created = await this.runner.run('gh', gistArgs);
    if (created.status !== 0) {
      throw new Error(`gh gist create failed: ${created.stderr.trim()}`);
    }

    const url = created.stdout.trim().split('\n').pop()!;
    return { id: this.gistIdFromUrl(url), url };
  }

  async writeAgentsTraceLink(prNumber: number, gistUrl: string): Promise<void> {
    const view = await this.runner.run('gh', ['pr', 'view', String(prNumber), '--json', 'body']);
    if (view.status !== 0) throw new Error(`gh pr view failed: ${view.stderr.trim()}`);

    let body = (JSON.parse(view.stdout).body as string) ?? '';
    if (MARKER_PATTERN.test(body)) {
      body = body.replaceAll(/🤖 agents-trace:\s*https:\/\/gist\.github\.com\/(?:[^\s]+)/g, `${NEW_MARKER} ${gistUrl}`);
    } else {
      body = body.trim() + `\n\n---\n${NEW_MARKER} ${gistUrl}\n`;
    }

    const edit = await this.runner.run('gh', ['pr', 'edit', String(prNumber), '--body', body]);
    if (edit.status !== 0) throw new Error(`gh pr edit failed: ${edit.stderr.trim()}`);
  }

  private parsePrNumber(input: string): string {
    const m = input.match(/(?:\/pull\/)?(\d+)$/);
    if (!m) throw new Error(`could not parse PR number from --pr ${input}`);
    return m[1]!;
  }

  private gistIdFromUrl(url: string): string {
    return url.trim().split('/').pop() ?? '';
  }

  private filenameFromDescription(description: string): string {
    const m = description.match(/PR #(\d+)/);
    return m ? `pr-${m[1]}.md` : 'agents-trace.md';
  }
}
