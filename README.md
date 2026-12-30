# Sanflix

I like running my own home media server, but most of the interfaces I tried felt bland. I wanted browsing my own library to feel like opening Netflix or another modern streaming service. Sanflix is my take on that idea, with a streaming-style interface for the movies, shows, music, and photos I keep at home.

![Sanflix home showing a featured title and movie and series shelves populated with test media](docs/images/sanflix-library.jpg)

[Quick start](#quick-start) · [Add media](#add-media) · [Playback and sharing](#playback-and-sharing) · [Photos](#photos) · [Docker](#docker) · [Development](#development)

## Quick start

Install Bun, Python 3.10 or newer, and FFmpeg with FFprobe on your path. [Bun installation](https://bun.sh/) · [Python downloads](https://www.python.org/downloads/) · [FFmpeg downloads](https://ffmpeg.org/download.html)

Run this from the repository root.

```sh
bun run dev
```

The launcher installs the locked dependencies, builds Astro, and starts Flask. Use the URL printed in the terminal for both the UI and API. It defaults to `http://127.0.0.1:5100` and uses the next available port if needed.

To watch from another device on your network, start with `bun run dev --lan`. Open the server's LAN address and sign in with the viewing password in `sanflix.env`.

Set `SANFLIX_APP_NAME=Homeflix` in `sanflix.env` and restart the server to give your instance its own name. The default is **Sanflix**.

Choose **Classic interface** in the library menu to switch in your browser. **Try the modern interface** in the classic footer switches back. Browser choices take precedence over the server default.

### macOS Catalina (Intel)

Install the Python 3.14 macOS installer and use your existing Node.js installation with npm. [Python macOS downloads](https://www.python.org/downloads/macos/)

From the repository root, run the npm script directly. It uses the bundled Astro build and starts Flask with the UI and API on the same address. You can skip `npm install`.

```sh
npm run dev
```

Open the URL printed by Sanflix, usually `http://127.0.0.1:5100`. For the modern interface, use Firefox 128 or later or Chrome 111 or later. [Tailwind browser compatibility](https://tailwindcss.com/docs/compatibility)

## Add media

Place files in `media/movies`, `media/series`, or `media/music` before starting Sanflix. Use a filename such as `Show.S01E01.mkv` so episodes group by season. You can also upload a file from **Library menu → Manage library → Add media** or rerun the scanner from the launcher’s Python environment.

```sh
python scan_media.py
```

To index a folder already mounted on the server, open **Library menu → Manage library → Libraries**, register the path, and select **Scan**. Use the library manager to update metadata, assign tags, and create curated channels. [Media libraries and catalog management](docs/MEDIA-MANAGEMENT.md)

## Playback and sharing

- **Browse and resume.** Use search or filter by library, channel, and tag. Continue Watching, My List, and watch history are stored in your browser. Open **Library menu → Playback settings** to choose whether Sanflix remembers your place in a video always, for a number of days, weeks, or months, or never.
- **Preview from the grid.** Hover over a video thumbnail on desktop to update the pinned featured area. With Featured hidden, the preview plays inside that thumbnail. Select a thumbnail to open Details. Use **Thumbnail size** in the header to choose a grid density.
- **Fill a channel from search.** Search or apply library, channel, or tag filters, then select **Add to channel** beside the results. Pick an existing channel or name a new one. The channel saves the matching playable items in the current order, including only the episodes that matched.
- **Organize as you watch.** Use **Save to** and **Tags** from the featured area, Details, or the player. Saving adds the title to My List and opens the channel picker. In **Tags**, check or uncheck as many tags as you like, or create one in the picker. Changes save as you go.
- **Preview and shuffle.** Home features the newest addition first, then rotates every 30 seconds while its controls are idle. Use **Pause featured rotation** to hold a title. Previews play at up to 1080p, start about a quarter of the way into the video, and default to muted. The preview sound and rotation settings are saved in your browser. Toggle **Autoplay previews** in the library menu, or use **Shuffle** to pick a video from the current tab, channel, or search. Use your browser’s Back and Forward buttons, or `[` and `]`, to move through the videos you’ve shuffled.
- **Browse without the featured panel.** Use **Hide featured preview** to give the grid more room, then **Show featured preview** to bring it back. Sanflix remembers your choice.
- **Watch on demand.** Play compatible files directly, select an audio track, and use the player’s HLS control to prepare a stream for reuse. Series include season selection and next-episode playback. [Playback details](docs/PLAYBACK-SYNC.md)
- **Upscale a video.** For eligible lower-resolution videos, choose **Upscale to 1080p** in Details or the player. FFmpeg prepares a separate stream on your server while you browse or watch. Once it’s ready, select **Play upscaled 1080p** in Details or switch quality in the player at your current position. Prepared streams are reused for the same video and audio track.
- **Keep watching while browsing.** Use the picture-in-picture button in a supported browser. Selecting a library title returns to the full player.
- **Share a title.** Open a title’s details to create a private link with an expiry and separate playback and download permissions. Revoke links under **Shared links**. Set `SANFLIX_SHARE_CREATORS=viewers` in `sanflix.env` if viewers should be able to create links.
- **Use Hub.** Play media from your device or send it directly to other Hub users over WebRTC.
- **Watch YouTube.** Search videos, channels, and playlists, save videos to revisit, and choose a streaming quality.

Press `/` to search the library. Double-tap either side of the player on a touch screen to skip ten seconds. Hover over any player control to see its shortcut.

| Keyboard shortcut | Player action |
| --- | --- |
| Space or K | Play / pause |
| Left / Right | Skip back / forward ten seconds |
| Up / Down | Volume |
| M | Mute |
| F | Full screen |
| C | Save to lists and channels |
| T | Tags |
| I | Video info |
| [ / ] | Previous / next video in the current results or shuffle history |
| R | Another random video during shuffle playback |
| E / N / O | Episodes / next episode / show or hide episode numbers |
| S | Playback speed |
| P | Picture-in-picture |
| H / U | Prepared playback / upscale to 1080p |
| Esc | Close the open panel, or go back to the library |

## Photos

Open **Photos** to browse gallery cards for folders and individual cards for photos in the current folder. Photos restores your scroll position when you go back to a folder or close the viewer. Use **Thumbnail size** to choose a photo grid size. Run **Scan** on existing photo libraries to generate thumbnails and read image dimensions.

Use browser Back and Forward to move through galleries and the photo viewer. Photos links include the current folder, tag, search, and open photo when applicable.

- **Play slideshow** includes photos in the current folder and its subfolders. **Shuffle photos** plays those photos in random order.
- Use **+** on any gallery card to add it to the queue. Select galleries across folders and open **Play queue** to play them in selection order. If galleries overlap, each photo plays once.
- Open **Tags** while viewing a photo to add or remove tags. In **Photos**, select a tag to browse or play its photos across libraries. Photo tags are also available under **Manage library → Tags** and in the media inventory.
- Photos open fitted to the available space. Use **1:1** for actual size, then drag, scroll, or use **Shift + arrow keys** to pan. Pinch or Ctrl-scroll to zoom.

| Keyboard shortcut | Photo viewer action |
| --- | --- |
| Left / Right | Previous / next photo |
| P or Space | Play / pause slideshow |
| 0 / 1 | Fit to screen / actual size |
| − / + | Zoom out / in |
| D | Choose slide duration from 1 to 60 seconds |
| T | Tags |
| F | Full screen |
| ? | Keyboard shortcuts |
| Esc | Close the gallery |

Manual interaction pauses the slideshow. Your duration and grid size are saved in your browser.

## Docker

Create `sanflix.env` if you have not used the local launcher, then build with Docker Compose. Review the host folder paths in `docker-compose.yml` before starting.

```sh
python make_secrets.py
docker compose up --build
```

The image builds the Astro frontend with Bun and serves it from Flask. The Compose example keeps the catalog, thumbnails, and HLS cache on persistent volumes and shows how to mount external media read-only. Register mounted folders under **Manage library → Libraries**. [Docker bind mounts](docs/MEDIA-MANAGEMENT.md#docker-bind-mounts)

Docker defaults to the Astro interface. Set `SANFLIX_UI=classic` in `sanflix.env` to make the classic interface the server default.

## Development

| Path | Purpose |
| --- | --- |
| `package.json`, `bun.lock`, `astro.config.mjs` | Frontend dependencies, lockfile, and build configuration |
| `frontend/` | Astro pages and components, Tailwind styles, and Heroicons |
| `app.py`, `modern_ui.py`, `serve.py` | Flask routes, frontend delivery, and the Waitress entry point |
| `static/`, `templates/` | Shared browser controllers and the classic interface |
| `catalog_store.py`, `scan_media.py`, `hls_manager.py` | Catalog persistence, media scanning, and HLS preparation |
| `hubroom.py`, `localgram.py`, `youtube_catalog.py` | Hub signaling, private title links, and YouTube discovery |

To build the frontend without starting a server, run `bun run build:ui`. With the Python dependencies installed, run `python -m unittest discover -s tests -p test_modern_ui.py` to check that Flask can render and serve the build. To use the build with a standalone Waitress server, set `SANFLIX_UI=modern` in `sanflix.env` and run `python serve.py`.

When changing Astro pages or styles, run `bun run build:prebuilt` and commit the updated `frontend/prebuilt/` bundle with the source changes. Use `bun run dev --prebuilt` to try the bundled interface locally.

## Credits

The browsing and title details took inspiration from [Nextflix](https://github.com/ayushiee/nextflix).

<details>
<summary>Artwork source</summary>

The built-in ImageGen tool created [the empty-library artwork](frontend/src/assets/cinema-entrance.jpg).

> Use case: photorealistic-natural. Generate a single extremely widescreen 2.4:1 cinematic still for the empty-library hero of an independent personal cinema app. A striking dark brutalist concrete cinematheque building and tall doorway with burnt orange-red light spilling onto black rain-wet pavement, blue-black night, deep shadow, a little warm mist. One tiny distant silhouetted figure standing near the entrance for visual scale. Entrance and architectural depth on rightmost third with right-side vanishing point. Left 50% has deep dark desaturated concrete and architectural texture, clean negative space for web copy. Film-grain texture, subtle halation, great black levels, burnt vermilion with understated warm/dark teal grading, stylish architectural photograph, wider framing with atmospheric margins, no logos, no signage, no text, no watermark.

</details>
