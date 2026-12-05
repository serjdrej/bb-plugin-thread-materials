# Thread Materials

Find files, images, links, and suggested terminal commands in a BB thread. Open **+ → Materials** in the thread's right panel, click **Materials** in the thread context card or compact context banner (shown whenever the thread has storage files or user attachments), or run **Thread Materials: Toggle panel** (`Mod+Shift+M`) from the command palette.

| View | What you can do |
| --- | --- |
| **Files** | Search thread storage, filter by format, and open files in BB's preview. Sort by name, modification date, or size. Toggle **Group by type** to keep formats together while sorting inside each group. |
| **Images** | Browse thumbnails of images in thread storage and supported local attachments. Click any thumbnail to open BB's full-size lightbox gallery with previous/next navigation. |
| **Links** | Search deduplicated HTTP and HTTPS links by title or address, copy a URL, insert a link into the active chat composer, or click **Go to message** for the latest source message. |
| **Commands** | Search and copy shell commands from labeled code blocks in assistant replies, including multiline Bash, PowerShell, and cmd snippets. Use **Go to message** to see the surrounding instructions. |

Use the **⋯** action button or right-click a file or image to open a preview, open externally (when supported on the host), download, copy its image or path, mention it in chat, or choose **Go to message** to jump to its latest matching attachment, mention, link, inline UI reference, or agent tool call. Materials searches earlier messages when needed. A bare filename is matched only when it identifies one file in the listing. Use **Load earlier messages** to include older links and commands.

## Requirements

- BB 0.51.0 or later and BB Plugin SDK 0.6.216 or later.
- File dates and sizes depend on the thread's host. Sorting by date and size is unavailable when that host cannot supply file metadata.

## Data access

The plugin reads the active thread's storage listing, file sizes and modification times, and user and assistant messages through BB. Known service directories such as npm caches, `node_modules`, and Python caches are excluded from the listing before the file limit is applied. Its host handler rejects symlinked storage roots and resolves file paths inside the thread's storage before reading metadata. The gallery uses BB's authenticated file routes. Terminal commands are shown as text for manual use.

## Install in BB

```sh
bb plugin install 'git:https://github.com/serjdrej/bb-plugin-thread-materials.git@^0.2.0'
```

## Install from a checkout

Run from the plugin directory on the machine running BB.

```sh
npm ci --ignore-scripts
bb plugin install path:.
```

## Validate a change

```sh
npm run typecheck
npm test
bb plugin types --check
bb plugin build .
```

## License

[MIT](LICENSE)
