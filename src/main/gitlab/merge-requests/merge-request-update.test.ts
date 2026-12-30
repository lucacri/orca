import { beforeEach, expect, it, vi } from 'vitest'
import { glabExecFileAsync } from '../../git/command-runner/hosted-cli/glab-exec-file'
import { updateMR } from './merge-request-update'

vi.mock('../../git/command-runner/hosted-cli/glab-exec-file', () => ({
  glabExecFileAsync: vi.fn()
}))

// Read once and cached, so every test gets the same logins.
const AUTH_STATUS = ['gitlab.com', 'git.internal']
  .map((host) => `${host}\n  ✓ Logged in to ${host} as dev (keyring)`)
  .join('\n')

beforeEach(() => {
  vi.mocked(glabExecFileAsync).mockReset()
})

it('never lets an approval value pick another GitLab endpoint', async () => {
  const updates = JSON.parse('{"approval":"../../../projects/1/merge_requests/2/approve"}')

  await expect(
    updateMR('/repo', 1, updates, undefined, null, { host: 'git.internal', path: 'g/p' })
  ).resolves.toEqual({ ok: false, error: 'Unknown merge request approval action' })
  expect(glabExecFileAsync).not.toHaveBeenCalled()
})

it('never approves without the commit the reviewer saw', async () => {
  const project = { host: 'git.internal', path: 'g/p' }
  for (const expectedHeadSha of [undefined, '', 'abc123']) {
    await expect(
      updateMR('/repo', 1, { approval: 'approve', expectedHeadSha }, undefined, null, project)
    ).resolves.toEqual({
      ok: false,
      error: 'The reviewed commit is unknown. Refresh the merge request, then approve again.'
    })
  }
  expect(glabExecFileAsync).not.toHaveBeenCalled()
})

it("approves on the review's host, not the one the checkout points at", async () => {
  vi.mocked(glabExecFileAsync).mockImplementation(async (args) => ({
    stdout: args[0] === 'auth' ? AUTH_STATUS : '{}',
    stderr: ''
  }))
  const expectedHeadSha = 'a'.repeat(40)

  await expect(
    updateMR('/repo', 1, { approval: 'approve', expectedHeadSha }, undefined, null, {
      host: 'git.internal',
      path: 'g/p'
    })
  ).resolves.toEqual({ ok: true })
  expect(vi.mocked(glabExecFileAsync).mock.lastCall?.[0]).toEqual(
    expect.arrayContaining(['--hostname', 'git.internal', `sha=${expectedHeadSha}`])
  )
})
