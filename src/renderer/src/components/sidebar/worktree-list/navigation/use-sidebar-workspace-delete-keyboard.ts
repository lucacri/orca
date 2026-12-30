import { useCallback, useState } from 'react'
import type React from 'react'
import { keybindingMatchesAction } from '../../../../../../shared/keybindings/matching'
import type { KeybindingOverrides } from '../../../../../../shared/keybindings/types'
import { createKeyboardDoubleTapReader } from '@/hooks/app-commands/keyboard-double-tap-reader'
import { getShortcutPlatform } from '@/lib/keyboard/shortcut-platform'
import { getWorktreeHostIdentity } from '../../../../../../shared/worktree/host-qualified-identity'
import { folderWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import {
  armWorkspaceDeleteConfirmation,
  confirmWorkspaceDeleteConfirmation
} from '../../workspace-actions/deletion/workspace-delete-confirmation'
import {
  runWorktreeContextMenuDeleteIntent,
  type WorktreeContextMenuDeleteIntent
} from '../../workspace-actions/context-menu/worktree-context-menu-delete-intent'

export function useSidebarWorkspaceDeleteKeyboard({
  keybindings,
  resolveDeleteIntent,
  deleteSelection
}: {
  keybindings: KeybindingOverrides
  resolveDeleteIntent: () => WorktreeContextMenuDeleteIntent | null
  deleteSelection: (intent: WorktreeContextMenuDeleteIntent) => void
}) {
  const [{ readKeyDown, readKeyUp, reset: resetDeleteGesture }] = useState(
    createKeyboardDoubleTapReader
  )
  const handleDeleteKeyDown = useCallback(
    (e: React.KeyboardEvent): boolean => {
      const detected = readKeyDown(e.nativeEvent)
      if (
        !keybindingMatchesAction(
          'workspace.delete',
          detected ? { doubleTapModifier: detected.modifier } : e,
          getShortcutPlatform(),
          keybindings
        )
      ) {
        return false
      }
      if (e.repeat) {
        e.preventDefault()
        e.stopPropagation()
        return true
      }
      const intent = resolveDeleteIntent()
      if (intent) {
        e.preventDefault()
        e.stopPropagation()
        deleteSelection(intent)
      }
      return true
    },
    [readKeyDown, keybindings, resolveDeleteIntent, deleteSelection]
  )
  const handleContainerKeyUp = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) {
        resetDeleteGesture()
        return
      }
      readKeyUp(e.nativeEvent)
    },
    [readKeyUp, resetDeleteGesture]
  )
  return { handleDeleteKeyDown, handleContainerKeyUp, resetDeleteGesture }
}

/** Batches and threads keep their dialog; a single row deletes on a second press while its prompt shows. */
export function requestSidebarWorkspaceDelete(intent: WorktreeContextMenuDeleteIntent): void {
  if (intent.kind === 'batch' || intent.kind === 'threads') {
    runWorktreeContextMenuDeleteIntent(intent)
    return
  }
  const identity =
    intent.kind === 'worktree'
      ? getWorktreeHostIdentity(intent.worktree)
      : getWorktreeHostIdentity({
          id: folderWorkspaceKey(intent.folderWorkspaceId),
          hostId: intent.executionHostId
        })
  if (isDeleteConfirmationOnScreen(identity) && confirmWorkspaceDeleteConfirmation(identity)) {
    runWorktreeContextMenuDeleteIntent(intent, undefined, { confirmed: true })
    return
  }
  armWorkspaceDeleteConfirmation(identity)
}

// Why: a filtered-out row never draws the prompt, and a modal hides it; never delete unseen.
function isDeleteConfirmationOnScreen(identity: string): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-workspace-delete-confirm]')).some(
    (notice) =>
      notice.dataset.workspaceDeleteConfirm === identity && !notice.closest('[aria-hidden="true"]')
  )
}
