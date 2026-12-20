// @faro/file-ui — transport-agnostic React file-browser UI.
//
// Bring your own FileSystemAdapter (SFTP, S3, HTTP, in-memory…) + PaneSettings,
// wrap the tree in <FileUiProvider>, and render <FilePane>. The components never
// import a transport — they talk only to the injected adapter.

export { FilePane, type FocusedFileItem } from "./components/FilePane";
export { FileUiProvider, useFileUi } from "./context";
export type {
  FileSystemAdapter,
  PaneSettings,
  FileUiValue,
  NotifyAction,
} from "./context";

// Re-usable presentational pieces, in case a host wants to compose its own UI.
export { ContextMenu, type MenuItem } from "./components/ContextMenu";
export { PromptModal } from "./components/PromptModal";
export { ConfirmModal } from "./components/ConfirmModal";
export { PropertiesModal } from "./components/PropertiesModal";
export { Skeleton, FileListSkeleton } from "./components/Skeleton";
export { EmptyState } from "./components/EmptyState";
export { Thumbnail } from "./components/Thumbnail";

// File-type icons: the default extension→icon map + helpers. Pass a custom
// resolver to <FileUiProvider iconFor={...}> to override.
export {
  fileIcon,
  isImage,
  imageMime,
  extOf,
  type FileIconSpec,
} from "./lib/fileIcons";

// A Material Icon Theme SVG URL for a filename (folders/unknown → undefined).
export { materialIconUrl } from "./lib/materialIcons";

// Remappable file-browser key actions: the default combos + a combo matcher.
export {
  DEFAULT_FILE_BROWSER_KEYBINDINGS,
  comboFromEvent,
  formatCombo,
  isMacPlatform,
  isComposing,
  shouldConfirmOnEnter,
  type FileBrowserAction,
} from "./lib/keys";
export { InlineRename } from "./components/InlineRename";

// Hooks + utils.
export { usePathHistory } from "./hooks/usePathHistory";
export { useDialog } from "./hooks/useDialog";
export {
  useDeferredLoading,
  Deferred,
  LOADING_DELAY_MS,
  NOT_FOUND_DELAY_MS,
} from "./hooks/useDeferredLoading";
export { cn } from "./lib/cn";
export {
  DEFAULT_COLUMN_WIDTHS,
  COLUMN_MIN_PX,
  resizeColumns,
  columnTemplate,
  type ColumnId,
  type ColumnWidths,
} from "./lib/columns";
export { fmtSize, fmtMtime, formatMode, setHour12Clock } from "./lib/format";
export {
  baseName,
  parentOf,
  joinPath,
  samePath,
  isSameOrInside,
  pasteProblem,
  uniqueName,
  renameClash,
  isCaseOnlyRename,
  describeKinds,
  describeItems,
  exactBytes,
} from "./lib/fileOps";
export {
  recordOp,
  trashRecovery,
  undoLast,
  redoLast,
  peekUndo,
  peekRedo,
  describe as describeUndo,
  dropSession as dropUndoSession,
  subscribeUndo,
  undoVersion,
  onUndoApplied,
  requestUndo,
  type UndoEntry,
  type UndoOp,
  type UndoOutcome,
  type TrashResult,
  type RestoreResult,
} from "./lib/fileUndo";
export { getFileClipboard, setFileClipboard, type FileClipboard } from "./lib/fileClipboard";

// Types.
export {
  LOCAL_SESSION,
  type FileKind,
  type DirEntry,
  type DirectoryListing,
  type Capabilities,
  type SessionId,
  type SortField,
  type SortDirection,
  type PaneViewMode,
  type PaneDensity,
  type ArchiveFormat,
  type CompressFormat,
  type Ownership,
  opensAsFolder,
} from "./types";
