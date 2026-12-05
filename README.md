# Thread Materials

Find files, images, links, and suggested terminal commands in a BB thread. Open **+ → Materials** in the thread's right panel, click **Materials** in the thread context card, compact context banner, or **Info** tab, choose **Show materials** from a message's **…** menu, or run **Thread Materials: Toggle panel** (`Mod+Shift+M`) from the command palette.

| View | What you can do |
| --- | --- |
| **Files** | Fuzzy-search thread storage, filter by format and sort inside the **Filter & Sort** popover, see which files are already open in BB's panel, and open files in BB's preview. |
| **Images** | Browse thumbnails of images in thread storage and supported local attachments, filter by source, and click any thumbnail to open BB's full-size lightbox gallery with previous/next navigation. |
| **Links** | Search deduplicated HTTP and HTTPS links by title, URL, or domain, filter by author (`You` / `Agent`) or domain, copy a URL, insert a link into the chat composer, or jump back to the source message. |
| **Commands** | Search and copy shell commands from assistant replies (including multiline Bash, PowerShell, and cmd snippets), filter by shell, and expand commands into BB's syntax-highlighted source viewer with line selection. |

Use the **⋯** action button or right-click any file, image, link, or command to run its actions (open preview/externally, download, copy, insert/mention in chat, toggle syntax highlighting) or choose **Go to message** to jump to its latest matching source message. In chat, choose **Show materials** on any message that has materials to filter the panel directly to that message. Press `/` to focus search and `j`/`k` or arrow keys to move through items.

## Requirements

- BB 0.51.0 or later and BB Plugin SDK 0.6.216 or later.
- File dates and sizes depend on the thread's host. Sorting by date and size is unavailable when that host cannot supply file metadata.

## Data access

The plugin indexes the active thread's storage listing and user/assistant timeline on the BB server (keeping markdown parsing off the browser) and caches results per thread with live invalidation. Known service directories such as npm caches, `node_modules`, and Python caches are excluded from the listing before the file limit is applied. Its host handler rejects symlinked storage roots and resolves file paths inside the thread's storage before reading metadata. The gallery uses BB's authenticated file routes. Terminal commands are shown as text for manual use.

## Install in BB

```sh
bb plugin install 'git:https://github.com/serjdrej/bb-plugin-thread-materials.git@^0.3.0'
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
