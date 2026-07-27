import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import { Release } from '../src/release';

vi.mock('@actions/core', () => ({
  getInput: vi.fn(),
  setFailed: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

function mockOctokit() {
  const getReleaseByTag = vi.fn();
  const generateReleaseNotes = vi.fn();
  const createRelease = vi.fn();
  const updateRelease = vi.fn();
  const deleteRelease = vi.fn();
  const getRef = vi.fn();
  const createRef = vi.fn();
  const deleteRef = vi.fn();
  const listReleaseAssets = vi.fn();
  const deleteReleaseAsset = vi.fn();
  const uploadReleaseAsset = vi.fn();
  const getRepo = vi.fn();

  const octokit = {
    rest: {
      repos: {
        getReleaseByTag,
        generateReleaseNotes,
        createRelease,
        updateRelease,
        deleteRelease,
        listReleaseAssets,
        deleteReleaseAsset,
        uploadReleaseAsset,
        get: getRepo,
      },
      git: { getRef, createRef, deleteRef },
    },
  } as any;

  return { octokit, getReleaseByTag, generateReleaseNotes, createRelease, updateRelease, deleteRelease, getRef, createRef, deleteRef, listReleaseAssets, deleteReleaseAsset, uploadReleaseAsset, getRepo };
}

/** 让 ensureRelease 成功返回指定 releaseId（跳过真实 API 调用） */
async function setupRelease(octokit: any, releaseId = 100, draft = false) {
  const { getReleaseByTag } = octokit.rest.repos;
  getReleaseByTag.mockResolvedValue({ data: { id: releaseId, draft } });
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('Release', () => {
  describe('ensureRelease', () => {
    it('should return existing draft release ID without converting', async () => {
      const { octokit, getReleaseByTag, updateRelease } = mockOctokit();
      getReleaseByTag.mockResolvedValue({ data: { id: 42, draft: true } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      const id = await release.ensureRelease('my body');

      expect(id).toBe(42);
      expect(updateRelease).not.toHaveBeenCalled();
      expect(getReleaseByTag).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', tag: 'v1.0.0',
      });
    });

    it('should convert existing published release to draft successfully', async () => {
      const { octokit, getReleaseByTag, updateRelease } = mockOctokit();
      getReleaseByTag.mockResolvedValue({ data: { id: 42, draft: false } });
      updateRelease.mockResolvedValue({});

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      const id = await release.ensureRelease('my body');

      expect(id).toBe(42);
      expect(updateRelease).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: 42,
        draft: true,
      });
    });

    it('should delete and recreate when existing release is immutable', async () => {
      const { octokit, getReleaseByTag, updateRelease, deleteRelease, createRelease, deleteRef, getRef, getRepo, createRef } = mockOctokit();
      getReleaseByTag.mockResolvedValue({ data: { id: 42, draft: false } });
      // updateRelease 因 immutable 失败
      updateRelease.mockRejectedValue({
        status: 422,
        message: 'Validation Failed: state cannot be changed when release is immutable',
      });
      deleteRelease.mockResolvedValue({});
      deleteRef.mockResolvedValue({});
      // ensureTag 需要的 mock：tag 已不存在（404），然后取默认分支、创建 tag ref
      getRef
        .mockRejectedValueOnce({ status: 404 }) // tag 不存在
        .mockResolvedValueOnce({ data: { object: { sha: 'abc123' } } }); // 默认分支 ref
      getRepo.mockResolvedValue({ data: { default_branch: 'main' } });
      createRef.mockResolvedValue({});
      createRelease.mockResolvedValue({ data: { id: 99 } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      const id = await release.ensureRelease('my body');

      // 应得到新的 release ID
      expect(id).toBe(99);
      // 应删除旧的 immutable release
      expect(deleteRelease).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', release_id: 42,
      });
      // 应删除 git tag（清除 tag_name 的 immutable 标记）
      expect(deleteRef).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', ref: 'tags/v1.0.0',
      });
      // 应重建 tag
      expect(createRef).toHaveBeenCalled();
      // 应创建新的 draft release
      expect(createRelease).toHaveBeenCalledWith(
        expect.objectContaining({ draft: true }),
      );
    });

    it('should create tag and release when release does not exist', async () => {
      const { octokit, getReleaseByTag, getRef, getRepo, createRef, createRelease } = mockOctokit();
      getReleaseByTag.mockRejectedValue({ status: 404 });
      getRef
        .mockRejectedValueOnce({ status: 404 }) // tag 不存在
        .mockResolvedValueOnce({ data: { object: { sha: 'abc123' } } }); // 默认分支 ref
      getRepo.mockResolvedValue({ data: { default_branch: 'main' } });
      createRef.mockResolvedValue({});
      createRelease.mockResolvedValue({ data: { id: 99 } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      const id = await release.ensureRelease('my body');

      expect(id).toBe(99);
      expect(createRef).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', ref: 'refs/tags/v1.0.0', sha: 'abc123',
      });
      expect(createRelease).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', tag_name: 'v1.0.0', name: 'v1.0.0',
        body: 'my body', draft: true, prerelease: false,
      });
    });

    it('should not create tag if it already exists', async () => {
      const { octokit, getReleaseByTag, getRef, createRef, createRelease } = mockOctokit();
      getReleaseByTag.mockRejectedValue({ status: 404 });
      getRef.mockResolvedValue({}); // tag 已存在
      createRelease.mockResolvedValue({ data: { id: 77 } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      const id = await release.ensureRelease('my body');

      expect(id).toBe(77);
      expect(createRef).not.toHaveBeenCalled();
    });

    it('should generate release notes when body is empty', async () => {
      const { octokit, getReleaseByTag, generateReleaseNotes, createRelease, getRef } = mockOctokit();
      getReleaseByTag.mockRejectedValue({ status: 404 });
      getRef.mockResolvedValue({});
      generateReleaseNotes.mockResolvedValue({ data: { body: 'auto notes' } });
      createRelease.mockResolvedValue({ data: { id: 55 } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      const id = await release.ensureRelease('');

      expect(id).toBe(55);
      expect(generateReleaseNotes).toHaveBeenCalled();
      expect(createRelease).toHaveBeenCalledWith(
        expect.objectContaining({ body: 'auto notes' }),
      );
    });

    it('should re-throw non-immutable update errors', async () => {
      const { octokit, getReleaseByTag, updateRelease } = mockOctokit();
      getReleaseByTag.mockResolvedValue({ data: { id: 42, draft: false } });
      updateRelease.mockRejectedValue(new Error('network error'));

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await expect(release.ensureRelease('body')).rejects.toThrow('network error');
    });

    it('should set needsPublish=true for newly created release', async () => {
      const { octokit, getReleaseByTag, getRef, createRelease, updateRelease } = mockOctokit();
      getReleaseByTag.mockRejectedValue({ status: 404 });
      getRef.mockResolvedValue({});
      createRelease.mockResolvedValue({ data: { id: 88 } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');
      await release.publishRelease();

      expect(updateRelease).toHaveBeenCalledWith(
        expect.objectContaining({ draft: false }),
      );
    });

    it('should set needsPublish=true for existing published release', async () => {
      const { octokit, getReleaseByTag, updateRelease } = mockOctokit();
      getReleaseByTag.mockResolvedValue({ data: { id: 42, draft: false } });
      updateRelease.mockResolvedValue({});

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');
      await release.publishRelease();

      // updateRelease 应为两次：先转 draft (+1)，后 publish (+1)
      expect(updateRelease).toHaveBeenCalledTimes(2);
      expect(updateRelease).toHaveBeenNthCalledWith(1, {
        owner: 'owner', repo: 'repo', release_id: 42, draft: true,
      });
      expect(updateRelease).toHaveBeenNthCalledWith(2, {
        owner: 'owner', repo: 'repo', release_id: 42, draft: false,
      });
    });

    it('should set needsPublish=true for existing draft release', async () => {
      const { octokit, getReleaseByTag, updateRelease } = mockOctokit();
      getReleaseByTag.mockResolvedValue({ data: { id: 42, draft: true } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');
      await release.publishRelease();

      // updateRelease 只被 publish 调用一次
      expect(updateRelease).toHaveBeenCalledTimes(1);
      expect(updateRelease).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', release_id: 42, draft: false,
      });
    });

    it('should publish after immutable delete+recreate', async () => {
      const { octokit, getReleaseByTag, updateRelease, deleteRelease, createRelease, deleteRef, getRef, getRepo, createRef } = mockOctokit();
      getReleaseByTag.mockResolvedValue({ data: { id: 42, draft: false } });
      // 第一次 updateRelease（转 draft）失败，第二次（publish）成功
      updateRelease
        .mockRejectedValueOnce({
          status: 422,
          message: 'state cannot be changed when release is immutable',
        })
        .mockResolvedValue({});
      deleteRelease.mockResolvedValue({});
      deleteRef.mockResolvedValue({});
      getRef
        .mockRejectedValueOnce({ status: 404 }) // tag 不存在
        .mockResolvedValueOnce({ data: { object: { sha: 'abc123' } } }); // 默认分支 ref
      getRepo.mockResolvedValue({ data: { default_branch: 'main' } });
      createRef.mockResolvedValue({});
      createRelease.mockResolvedValue({ data: { id: 99 } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');
      await release.publishRelease();

      // updateRelease 被调用两次：转 draft（失败），publish 新 release（成功）
      expect(updateRelease).toHaveBeenCalledTimes(2);
      // 第一次尝试转 draft（失败，触发 delete+recreate）
      expect(updateRelease).toHaveBeenNthCalledWith(1, {
        owner: 'owner', repo: 'repo', release_id: 42, draft: true,
      });
      // 第二次 publish 新的 release
      expect(updateRelease).toHaveBeenNthCalledWith(2, {
        owner: 'owner', repo: 'repo', release_id: 99, draft: false,
      });
      expect(deleteRelease).toHaveBeenCalledTimes(1);
      expect(deleteRef).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', ref: 'tags/v1.0.0',
      });
    });
  });

  describe('publishRelease', () => {
    it('should call updateRelease to publish the release', async () => {
      const { octokit, getReleaseByTag, getRef, createRelease, updateRelease } = mockOctokit();
      getReleaseByTag.mockRejectedValue({ status: 404 });
      getRef.mockResolvedValue({});
      createRelease.mockResolvedValue({ data: { id: 99 } });

      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');
      await release.publishRelease();

      expect(updateRelease).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: 99,
        draft: false,
      });
    });
  });

  describe('uploadAll', () => {
    beforeEach(() => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from('content'));
    });

    it('should upload all files successfully', async () => {
      const { octokit, listReleaseAssets, uploadReleaseAsset } = mockOctokit();
      listReleaseAssets.mockResolvedValue({ data: [] });
      uploadReleaseAsset.mockResolvedValue({
        data: { name: 'file.txt', browser_download_url: 'https://example.com/file.txt' },
      });

      await setupRelease(octokit);
      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');

      const assets = await release.uploadAll(['file.txt']);
      expect(assets).toHaveLength(1);
      expect(assets[0].name).toBe('file.txt');
      expect(uploadReleaseAsset).toHaveBeenCalledTimes(1);
    });

    it('should delete existing asset with same name before upload', async () => {
      const { octokit, listReleaseAssets, deleteReleaseAsset, uploadReleaseAsset } = mockOctokit();
      listReleaseAssets.mockResolvedValue({
        data: [{ id: 1, name: 'file.txt' }],
      });
      uploadReleaseAsset.mockResolvedValue({
        data: { name: 'file.txt', browser_download_url: 'https://example.com/file.txt' },
      });

      await setupRelease(octokit);
      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');

      const assets = await release.uploadAll(['file.txt']);
      expect(assets).toHaveLength(1);
      expect(deleteReleaseAsset).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', asset_id: 1,
      });
    });

    it('should delete multiple existing assets before upload', async () => {
      const { octokit, listReleaseAssets, deleteReleaseAsset, uploadReleaseAsset } = mockOctokit();
      listReleaseAssets
        .mockResolvedValueOnce({ data: [{ id: 1, name: 'a.txt' }] })
        .mockResolvedValueOnce({ data: [{ id: 2, name: 'b.txt' }] });
      uploadReleaseAsset
        .mockResolvedValueOnce({ data: { name: 'a.txt', browser_download_url: 'https://example.com/a.txt' } })
        .mockResolvedValueOnce({ data: { name: 'b.txt', browser_download_url: 'https://example.com/b.txt' } });

      await setupRelease(octokit);
      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');

      const assets = await release.uploadAll(['a.txt', 'b.txt']);
      expect(assets).toHaveLength(2);
      expect(deleteReleaseAsset).toHaveBeenCalledTimes(2);
    });

    it('should retry on upload failure and succeed', async () => {
      const { octokit, listReleaseAssets, uploadReleaseAsset } = mockOctokit();
      listReleaseAssets.mockResolvedValue({ data: [] });
      uploadReleaseAsset
        .mockRejectedValueOnce(new Error('network error'))
        .mockResolvedValueOnce({ data: { name: 'file.txt', browser_download_url: 'https://example.com/file.txt' } });

      await setupRelease(octokit);
      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');

      const assets = await release.uploadAll(['file.txt']);
      expect(assets).toHaveLength(1);
      expect(uploadReleaseAsset).toHaveBeenCalledTimes(2);
    });

    it('should throw immediately on 422 without retry', async () => {
      const { octokit, listReleaseAssets, uploadReleaseAsset } = mockOctokit();
      listReleaseAssets.mockResolvedValue({ data: [] });
      uploadReleaseAsset.mockRejectedValue({ status: 422, message: 'Cannot upload assets to an immutable release.' });

      await setupRelease(octokit);
      const release = new Release(octokit, 'owner', 'repo', 'v1.0.0');
      await release.ensureRelease('body');

      const assets = await release.uploadAll(['file.txt']);
      expect(assets).toHaveLength(0);
      expect(uploadReleaseAsset).toHaveBeenCalledTimes(1);
    });
  });
});
