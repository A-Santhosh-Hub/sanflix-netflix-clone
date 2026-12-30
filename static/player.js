(function () {
            'use strict';
            const {readStore, writeStore, readProgress, readResumeMemory, streamURL, requestJSON, escapeHTML, displayTitle} = Sanflix;
            // ─── State ───
            const playerConfig = document.getElementById('player-config');
            let mediaId = playerConfig.dataset.mediaId;
            let returnTo = playerConfig.dataset.returnTo || '/';
            const queue = window.SanflixQueue;
            const titleActions = window.SanflixTitleActions;
            const saveTitleButton = document.getElementById('btn-player-save');
            const tagsButton = document.getElementById('btn-player-tags');
            let queueKey = queue ? new URLSearchParams(location.search).get('queue') || '' : '';
            let playbackQueue = queue?.recall(queueKey);
            // Position in the shuffled queue's trail, kept in the URL so browser history restores it.
            let shuffleStep = 0;
            let shuffledTitles;
            let itemRequest = 0;
            let itemLoading = false;
            let boundControls = false;
            let pip;
            let mediaData = null;
            let allMedia = [];
            let isPlaying = false;
            let controlsTimeout = null;
            let speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
            let currentSpeedIndex = 3;
            let isTranscoded = false;
            let forceTranscode = false;
            let pendingResume = 0;
            let finished = false;
            let streamStrategy = 'direct'; // 'direct', 'remux', or 'transcode'
            let totalDuration = 0;
            let streamOffset = 0;
            let saveProgressTimer = null;
            let lastDoubleTap = { time: 0, side: null };
            let hlsInstance = null;       // hls.js instance
            let hlsMode = false;           // True when playing via HLS
            let hlsPollTimer = null;
            let nextTimer = null;
            let liveMaxHeight = 1080;
            let audioTracks = [];
            let selectedAudio = null;
            let audioRequest = 0;
            let autoplayAfterLoad = true;
            let playAttempt = 0;
            let originalStreamInfo;
            let activeUpscale = false;
            let lastInputMode = 'pointer';

            function playerUrl(id, upscale = false) {
                const context = (queueKey ? `&queue=${encodeURIComponent(queueKey)}` : '') +
                    (playbackQueue?.shuffled ? `&shuffle=${shuffleStep}` : '');
                return `/player/${encodeURIComponent(id)}?return_to=${encodeURIComponent(returnTo)}${context}${upscale ? '&upscale=1080' : ''}`;
            }
            function backToLibrary() {
                clearTimeout(nextTimer);
                if (pip?.browse()) return;
                window.location.assign(returnTo);
            }

            function queueTitles() {
                const byId = new Map(allMedia.map(item => [item.id, item]));
                return playbackQueue
                    ? queue.ordered(playbackQueue.ids.map(id => byId.get(id)))
                    : queue.ordered(allMedia);
            }

            function updateQueueControls() {
                if (!queue) return;
                const titles = queueTitles();
                for (const id of ['btn-previous-video', 'btn-next-video']) {
                    document.getElementById(id).classList.toggle('hidden', titles.length < 2);
                }
                document.getElementById('btn-previous-video').disabled = Boolean(playbackQueue?.shuffled) && !canStepShuffle(-1);
                document.getElementById('btn-player-shuffle').classList.toggle('hidden',
                    !playbackQueue?.shuffled || !titles.some(item => item.id !== mediaId && queue.isVideo(item)));
                pip?.setAvailable(queue.isVideo(mediaData));
                if (navigator.mediaSession) {
                    for (const [action, direction] of [['previoustrack', -1], ['nexttrack', 1]]) {
                        try {
                            navigator.mediaSession.setActionHandler(action, titles.length > 1 ? () => playAdjacent(direction) : null);
                        } catch (_) { /* Media Session actions vary by browser. */ }
                    }
                }
            }

            function canStepShuffle(direction) {
                return Boolean(playbackQueue?.shuffled && playbackQueue.trail[shuffleStep + direction]);
            }

            function playAdjacent(direction) {
                // Shuffled videos are browser history entries, so stepping through them is Back or Forward.
                if (canStepShuffle(direction)) {
                    window.history.go(direction);
                    return;
                }
                if (playbackQueue?.shuffled) {
                    if (direction > 0) shuffleTitle();
                    return;
                }
                const item = queue.adjacent(queueTitles(), mediaId, direction);
                if (item) switchTitle(item.id);
            }

            function startTrail(id) {
                shuffleStep = Math.max(0, Number.parseInt(new URLSearchParams(location.search).get('shuffle'), 10) || 0);
                if (playbackQueue?.shuffled && playbackQueue.trail[shuffleStep] !== id) {
                    shuffleStep = 0;
                    playbackQueue.trail = [id];
                    queue.saveTrail(queueKey, playbackQueue.trail);
                }
                shuffledTitles = new Set([id, ...(playbackQueue?.trail || [])]);
            }

            function shuffleTitle() {
                const item = queue.random(queueTitles(), mediaId, shuffledTitles);
                if (item) switchTitle(item.id);
            }

            function switchTitle(id, upscale = false, newQueue = false) {
                if (!queue) {
                    window.location.replace(playerUrl(id, upscale));
                    return;
                }
                if (id === mediaId && !newQueue) {
                    window.history.replaceState(null, '', playerUrl(id, upscale || activeUpscale));
                    if ((mediaData || itemLoading) && (!upscale || activeUpscale)) return;
                } else {
                    if (newQueue) {
                        shuffleStep = 0;
                        shuffledTitles = new Set();
                        if (playbackQueue) playbackQueue.trail = [id];
                    } else if (playbackQueue?.shuffled) {
                        playbackQueue.trail = [...playbackQueue.trail.slice(0, ++shuffleStep), id];
                    }
                    if (playbackQueue?.shuffled) queue.saveTrail(queueKey, playbackQueue.trail);
                    // Each video gets its own entry so Back returns to the one watched before it.
                    window.history.pushState(null, '', playerUrl(id, upscale || (id === mediaId && activeUpscale)));
                    shuffledTitles.add(id);
                    if (id === mediaId && (mediaData || itemLoading) && (!upscale || activeUpscale)) return;
                }
                void init(id, upscale);
            }

            function restoreTitle() {
                const match = location.pathname.match(/^\/player\/([^/]+)$/);
                if (!match) return;
                const id = decodeURIComponent(match[1]);
                const query = new URLSearchParams(location.search);
                const key = query.get('queue') || '';
                if (key !== queueKey) {
                    queueKey = key;
                    playbackQueue = queue.recall(key);
                    shuffledTitles = new Set(playbackQueue?.trail);
                }
                const target = query.get('return_to') || '/';
                returnTo = /^\/(?![\/\\])/.test(target) ? target : '/';
                shuffleStep = Math.max(0, Number.parseInt(query.get('shuffle'), 10) || 0);
                shuffledTitles.add(id);
                const upscale = query.get('upscale') === '1080';
                if (id !== mediaId || upscale !== activeUpscale) void init(id, upscale);
                else if (mediaData) updateQueueControls();
            }

            // ─── Elements ───
            const surface = document.getElementById('player-wrapper');
            const video = document.getElementById('video');
            const controls = document.getElementById('player-controls');
            const loading = document.getElementById('player-loading');
            const loadingBrand = document.querySelector('.loading-brand');
            const progressBar = document.getElementById('progress-bar');
            const progressFilled = document.getElementById('progress-filled');
            const progressBuffered = document.getElementById('progress-buffered');
            const progressThumb = document.getElementById('progress-thumb');
            const progressTooltip = document.getElementById('progress-tooltip');
            const timeCurrent = document.getElementById('time-current');
            const timeTotal = document.getElementById('time-total');
            const centerIndicator = document.getElementById('center-indicator');
            const centerIcon = document.getElementById('center-icon');
            const upscaleControl = window.SanflixUpscale?.create(
                document.getElementById('player-upscale'), document.getElementById('player-upscale-status'));

            function playbackPosition() {
                return (isTranscoded ? streamOffset : 0) + (video.currentTime || 0);
            }

            function setUpscaleActive(value) {
                activeUpscale = value;
                upscaleControl?.setActive(value);
                if (!window.history?.replaceState) return;
                const query = new URLSearchParams(location.search);
                if (value === (query.get('upscale') === '1080')) return;
                if (value) query.set('upscale', '1080');
                else query.delete('upscale');
                const search = query.toString();
                window.history.replaceState(window.history.state, '', location.pathname +
                    (search ? '?' + search : '') + location.hash);
            }

            function showUpscaleControl(info) {
                originalStreamInfo = info;
                upscaleControl?.set({
                    id: mediaId,
                    audio: selectedAudio,
                    variant: supportsHLS() ? info.upscale_1080 : null,
                    play: playlist => playHLS(playlist, playbackPosition(), !video.paused, true),
                    original: () => playOriginal(info, playbackPosition(), !video.paused),
                }, activeUpscale);
            }

            function playOriginal(info, position, autoplay) {
                streamStrategy = forceTranscode ? 'transcode' : info.strategy || 'direct';
                isTranscoded = streamStrategy !== 'direct';
                if (info.use_hls_auto && info.hls_playlist && supportsHLS()) playHLS(info.hls_playlist, position, autoplay);
                else loadVideo(position, autoplay);
            }

            function fallBackFromUpscaling() {
                const autoplay = video.readyState >= 2 ? !video.paused : autoplayAfterLoad;
                playOriginal(originalStreamInfo, pendingResume || playbackPosition(), autoplay);
                upscaleControl?.showError('The upscaled stream could not play. Switched to the original.');
            }

            // Loading hint text
            function setLoadingHint(text) {
                let hint = document.getElementById('loading-hint');
                if (!hint) {
                    hint = document.createElement('div');
                    hint.id = 'loading-hint';
                    hint.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 0.85rem; font-family: Inter, sans-serif; margin-top: 8px;';
                    loading.appendChild(hint);
                }
                hint.textContent = text;
            }

            // ─── Initialize ───
            async function init(id = mediaId, upscale = false) {
                ++playAttempt;
                upscaleControl?.reset();
                activeUpscale = false;
                const request = ++itemRequest;
                if (queue) {
                    titleActions?.close(false);
                    saveProgress();
                    itemLoading = true;
                    mediaData = null;
                    updateTitleActions();
                    mediaId = id;
                    audioRequest++;
                    forceTranscode = false;
                    clearTimeout(nextTimer);
                    clearTimeout(saveProgressTimer);
                    saveProgressTimer = null;
                    closeHLSPanel();
                    document.getElementById('up-next').classList.add('hidden');
                    document.getElementById('metadata-panel').classList.remove('open');
                    document.getElementById('episode-sidebar').classList.remove('open');
                    document.getElementById('audio-status').textContent = '';
                    pip?.setAvailable(false);
                    video.pause();
                    loading.classList.remove('hidden');
                    setLoadingHint('Loading…');
                    timeCurrent.textContent = '0:00';
                    progressFilled.style.width = progressBuffered.style.width = progressThumb.style.left = '0%';
                }
                try {
                    const itemPath = encodeURIComponent(id);
                    const [item, library, initialStreamInfo] = await Promise.all([
                        requestJSON('/api/media/' + itemPath),
                        allMedia.length ? allMedia : requestJSON('/api/media'),
                        requestJSON('/api/stream-info/' + itemPath)
                    ]);
                    if (request !== itemRequest) return;
                    let streamInfo = initialStreamInfo;
                    const tracks = streamInfo.audio_tracks || [];
                    const savedAudio = readStore('sanflix_audio_tracks', {})[id];
                    if (tracks.some(track => track.index === savedAudio) && savedAudio !== streamInfo.selected_audio_index) {
                        try {
                            streamInfo = await requestJSON('/api/stream-info/' + itemPath + '?audio=' + savedAudio);
                        } catch (_) { /* The default track remains playable if restoring a choice fails. */ }
                    }
                    if (request !== itemRequest) return;
                    mediaData = item;
                    allMedia = library;
                    updateTitleActions();
                    audioTracks = tracks;
                    selectedAudio = streamInfo.selected_audio_index ?? null;
                    streamStrategy = streamInfo.strategy || 'direct';
                    liveMaxHeight = streamInfo.live_max_height || 1080;
                    isTranscoded = streamStrategy !== 'direct';
                    totalDuration = Number(mediaData.duration_seconds) || 0;
                    const saved = readProgress()[mediaId];
                    const startTime = saved && saved.time > 5 && saved.percent < 99 ? saved.time : 0;
                    document.getElementById('player-title').textContent = displayTitle({...mediaData, show: null});
                    const show = [mediaData.show];
                    if (mediaData.season) show.push('Season ' + mediaData.season);
                    document.getElementById('player-show-info').textContent = show.filter(Boolean).join(' · ');
                    document.getElementById('player-episode-number').textContent = mediaData.episode ? 'Episode ' + mediaData.episode : '';
                    const episodeNumberButton = document.getElementById('btn-episode-numbers');
                    episodeNumberButton.classList.toggle('hidden', !mediaData.episode);
                    document.title = mediaData.title + ' — ' + Sanflix.appName;
                    timeTotal.textContent = formatTime(totalDuration);
                    video.poster = mediaData.media_type === 'audio' ? '/static/audio.svg' : '';
                    if (!boundControls) {
                        surface.tabIndex = -1;
                        setupPlaybackEvents();
                        setupControls();
                        setupKeyboard();
                        setupDoubleTapSeek();
                        bindAudioTracks();
                        boundControls = true;
                        focusPlayer();
                    }
                    renderAudioTracks();
                    setupEpisodes();
                    updateQueueControls();
                    itemLoading = false;
                    showUpscaleControl(streamInfo);
                    if (upscale && streamInfo.upscale_1080?.playlist && supportsHLS()) {
                        playHLS(streamInfo.upscale_1080.playlist, startTime, true, true);
                    } else {
                        playOriginal(streamInfo, startTime, true);
                    }
                } catch (error) {
                    if (request !== itemRequest) return;
                    itemLoading = false;
                    console.error('Player initialization failed:', error);
                    setLoadingHint(error.message || 'Unable to load this media. Return to the library and retry.');
                    controls.classList.add('visible');
                    document.getElementById('btn-back').onclick = backToLibrary;
                }
            }

            function setupPlaybackEvents() {
                video.addEventListener('loadedmetadata', () => {
                    if (itemLoading) return;
                    const duration = isTranscoded ? totalDuration : video.duration;
                    timeTotal.textContent = formatTime(Number.isFinite(duration) ? duration : totalDuration);
                    video.playbackRate = speeds[currentSpeedIndex];
                    if (!isTranscoded && pendingResume > 0 && Number.isFinite(video.duration)) {
                        video.currentTime = Math.min(pendingResume, Math.max(0, video.duration - 0.1));
                        pendingResume = 0;
                    }
                    loading.classList.add('hidden');
                });
                video.addEventListener('canplay', () => { if (!itemLoading) loading.classList.add('hidden'); });
                video.addEventListener('waiting', () => {
                    if (itemLoading) return;
                    loading.classList.remove('hidden');
                    setLoadingHint('Buffering...');
                });
                video.addEventListener('playing', () => {
                    if (itemLoading) return;
                    clearTimeout(nextTimer);
                    document.getElementById('up-next').classList.add('hidden');
                    isPlaying = true;
                    finished = false;
                    updatePlayIcon();
                    loading.classList.add('hidden');
                    showControls();
                });
                video.addEventListener('pause', () => { isPlaying = false; updatePlayIcon(); showControls(); });
                video.addEventListener('error', () => {
                    if (itemLoading || !mediaData) return;
                    if (hlsMode) {
                        if (activeUpscale) {
                            fallBackFromUpscaling();
                            return;
                        }
                        setLoadingHint('The stream could not be played. Return to the library and retry.');
                        return;
                    }
                    if (!forceTranscode && video.error && [2, 3, 4].includes(video.error.code)) {
                        const position = (isTranscoded ? streamOffset : 0) + (video.currentTime || 0);
                        forceTranscode = true;
                        streamStrategy = 'transcode';
                        isTranscoded = true;
                        loadVideo(position, autoplayAfterLoad);
                    } else {
                        openHLSPanel();
                    }
                });
            }

            function loadVideo(startTime = 0, autoplay = true) {
                ++playAttempt;
                finished = false;
                autoplayAfterLoad = autoplay;
                if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
                hlsMode = false;
                setUpscaleActive(false);
                document.getElementById('btn-hls').classList.remove('hls-active');
                streamOffset = isTranscoded ? Math.max(0, startTime) : 0;
                pendingResume = isTranscoded ? 0 : startTime;
                document.getElementById('playback-mode').textContent = streamStrategy === 'transcode'
                    ? `Compatibility playback · up to ${liveMaxHeight}p` : 'Original video quality';
                video.preload = 'auto';
                loading.classList.remove('hidden');
                setLoadingHint(isTranscoded ? 'Preparing your video...' : 'Loading...');
                video.pause();
                video.src = streamURL(mediaData.file, streamOffset, forceTranscode, selectedAudio);
                if (autoplay) startPlayback(true);
            }

            function audioQuery(index = selectedAudio) {
                return Number.isInteger(index) ? '?audio=' + index : '';
            }

            function renderAudioTracks() {
                const control = document.getElementById('audio-control');
                const select = document.getElementById('audio-track');
                control.classList.toggle('hidden', audioTracks.length < 2);
                select.innerHTML = '';
                for (const [number, track] of audioTracks.entries()) {
                    const option = document.createElement('option');
                    option.value = String(track.index);
                    // Track numbers distinguish duplicate language / commentary tracks.
                    option.textContent = `${track.label || 'Audio'} · Track ${number + 1}`;
                    select.appendChild(option);
                }
                select.value = String(selectedAudio);
            }

            function bindAudioTracks() {
                const select = document.getElementById('audio-track');
                select.addEventListener('change', async () => {
                    const index = Number(select.value);
                    const request = ++audioRequest;
                    if (!audioTracks.some(track => track.index === index)) return;
                    const status = document.getElementById('audio-status');
                    if (index === selectedAudio) { status.textContent = ''; return; }
                    status.textContent = 'Changing audio…';
                    closeHLSPanel();
                    try {
                        const info = await requestJSON('/api/stream-info/' + mediaId + audioQuery(index));
                        if (request !== audioRequest) return;
                        const position = playbackPosition();
                        const autoplay = !video.paused;
                        selectedAudio = info.selected_audio_index;
                        streamStrategy = forceTranscode ? 'transcode' : info.strategy;
                        isTranscoded = streamStrategy !== 'direct';
                        const upscale = activeUpscale && info.upscale_1080?.playlist && supportsHLS();
                        showUpscaleControl(info);
                        if (upscale) {
                            playHLS(info.upscale_1080.playlist, position, autoplay, true);
                        } else if (info.hls_ready && info.hls_playlist && supportsHLS()) {
                            playHLS(info.hls_playlist, position, autoplay);
                        } else {
                            loadVideo(position, autoplay);
                        }
                        const saved = readStore('sanflix_audio_tracks', {});
                        saved[mediaId] = selectedAudio;
                        writeStore('sanflix_audio_tracks', saved);
                        select.value = String(selectedAudio);
                        status.textContent = '';
                    } catch (error) {
                        if (request !== audioRequest) return;
                        select.value = String(selectedAudio);
                        status.textContent = 'Audio could not be changed. Please try again.';
                    }
                });
                select.addEventListener('change', releasePointerFocus);
            }

            function seekTo(time) {
                const duration = isTranscoded ? totalDuration : video.duration;
                if (!Number.isFinite(time) || !Number.isFinite(duration)) return;
                const position = Math.max(0, Math.min(Math.max(0, duration - 0.1), time));
                if (isTranscoded) loadVideo(position, !video.paused);
                else video.currentTime = position;
            }

            // Keyboard shortcuts and auto-hide both depend on no control holding focus after it is used.
            function focusPlayer() {
                surface.focus?.({preventScroll: true});
            }

            function releasePointerFocus() {
                if (lastInputMode === 'pointer') focusPlayer();
            }

            function leavePopover() {
                // Clicking from a popover into a text field should leave the caret there.
                if (!document.activeElement?.matches('input, select, textarea')) focusPlayer();
            }

            function closePanel(id) {
                const panel = document.getElementById(id);
                if (!panel.classList.contains('open')) return false;
                panel.classList.remove('open');
                focusPlayer();
                showControls();
                return true;
            }

            function setupControls() {
                controls.addEventListener('click', event => {
                    // Browsers report a click count of 0 when a button is activated from the keyboard.
                    if (event.detail > 0 && event.target.closest('button, [role="slider"]') && !titleActions?.isOpen()) focusPlayer();
                });
                document.getElementById('volume-slider').addEventListener('change', releasePointerFocus);
                for (const id of Object.keys(shortcutKeys)) describeControl(id);
                // Play/Pause
                document.getElementById('btn-playpause').addEventListener('click', togglePlay);
                document.addEventListener('pointerdown', showControls, {passive: true});
                // Returning focus to the video happens as the controls hide, so it must not bring them back.
                document.addEventListener('focusin', event => { if (event.target !== surface) showControls(); });

                // Time update
                video.addEventListener('timeupdate', () => {
                    if (itemLoading || !mediaData) return;
                    const duration = (isTranscoded && totalDuration) ? totalDuration : video.duration;
                    if (duration) {
                        const realTime = isTranscoded ? streamOffset + video.currentTime : video.currentTime;
                        const pct = (realTime / duration) * 100;
                        progressFilled.style.width = pct + '%';
                        progressThumb.style.left = pct + '%';
                        timeCurrent.textContent = formatTime(realTime);
                        progressBar.setAttribute('aria-valuemax', String(Math.floor(duration)));
                        progressBar.setAttribute('aria-valuenow', String(Math.floor(realTime)));
                        progressBar.setAttribute('aria-valuetext', `${formatTime(realTime)} of ${formatTime(duration)}`);

                        // Debounced save progress (every 5 seconds, not every frame)
                        debouncedSaveProgress();
                    }
                });

                // Buffered
                video.addEventListener('progress', () => {
                    const duration = (isTranscoded && totalDuration) ? totalDuration : video.duration;
                    if (video.buffered.length > 0 && duration) {
                        const buffEnd = video.buffered.end(video.buffered.length - 1);
                        const realBuffEnd = isTranscoded ? streamOffset + buffEnd : buffEnd;
                        progressBuffered.style.width = (realBuffEnd / duration * 100) + '%';
                    }
                });

                // Progress bar click — seek
                progressBar.addEventListener('click', (e) => {
                    const rect = progressBar.getBoundingClientRect();
                    const pct = (e.clientX - rect.left) / rect.width;
                    const duration = (isTranscoded && totalDuration) ? totalDuration : video.duration;
                    const seekTime = pct * duration;
                    seekTo(seekTime);
                });

                // Progress bar hover tooltip
                progressBar.addEventListener('keydown', e => {
                    const duration = isTranscoded ? totalDuration : video.duration;
                    const current = (isTranscoded ? streamOffset : 0) + video.currentTime;
                    const positions = {ArrowLeft: current - 10, ArrowRight: current + 10, Home: 0, End: duration};
                    if (Object.prototype.hasOwnProperty.call(positions, e.key)) {
                        e.preventDefault(); e.stopPropagation(); seekTo(positions[e.key]); showControls();
                    }
                });
                progressBar.addEventListener('mousemove', (e) => {
                    const rect = progressBar.getBoundingClientRect();
                    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                    const duration = (isTranscoded && totalDuration) ? totalDuration : video.duration;
                    const time = pct * duration;
                    progressTooltip.textContent = formatTime(time);
                    progressTooltip.style.left = (pct * 100) + '%';
                });

                // Rewind / Forward
                document.getElementById('btn-rewind').addEventListener('click', () => {
                    const realTime = isTranscoded ? streamOffset + video.currentTime : video.currentTime;
                    const seekTime = Math.max(0, realTime - 10);
                    seekTo(seekTime);
                });
                document.getElementById('btn-forward').addEventListener('click', () => {
                    const realTime = isTranscoded ? streamOffset + video.currentTime : video.currentTime;
                    const duration = (isTranscoded && totalDuration) ? totalDuration : video.duration;
                    const seekTime = Math.min(duration, realTime + 10);
                    seekTo(seekTime);
                });

                // Volume
                const volumeSlider = document.getElementById('volume-slider');
                document.getElementById('btn-volume').addEventListener('click', () => {
                    video.muted = !video.muted;
                    updateVolumeIcon();
                });
                volumeSlider.addEventListener('input', (e) => {
                    video.volume = parseFloat(e.target.value);
                    video.muted = false;
                    updateVolumeIcon();
                });

                // Speed
                document.getElementById('btn-speed').addEventListener('click', () => {
                    currentSpeedIndex = (currentSpeedIndex + 1) % speeds.length;
                    video.playbackRate = speeds[currentSpeedIndex];
                    document.getElementById('speed-display').textContent = speeds[currentSpeedIndex] + 'x';
                });

                // Fullscreen
                document.getElementById('btn-fullscreen').addEventListener('click', toggleFullscreen);

                // HLS button
                document.getElementById('btn-hls').addEventListener('click', openHLSPanel);
                const hlsCloseButton = document.getElementById('btn-hls-cancel');
                if (hlsCloseButton && !hlsCloseButton.onclick) hlsCloseButton.onclick = closeHLSPanel;

                // Back
                document.getElementById('btn-back').addEventListener('click', backToLibrary);
                if (queue) {
                    document.getElementById('btn-previous-video').addEventListener('click', () => playAdjacent(-1));
                    document.getElementById('btn-next-video').addEventListener('click', () => playAdjacent(1));
                    document.getElementById('btn-player-shuffle').addEventListener('click', shuffleTitle);
                }
                document.getElementById('btn-episodes').addEventListener('click', toggleEpisodeSidebar);
                document.getElementById('btn-next').addEventListener('click', () => {
                    const episode = findNextEpisode();
                    if (episode) switchTitle(episode.id);
                });
                document.getElementById('ep-close').addEventListener('click', () => closePanel('episode-sidebar'));

                // Episode number visibility
                document.getElementById('btn-episode-numbers').addEventListener('click', () => {
                    const hidden = document.body.classList.toggle('hide-episode-numbers');
                    const button = document.getElementById('btn-episode-numbers');
                    button.setAttribute('aria-pressed', String(hidden));
                    const label = hidden ? 'Show episode numbers' : 'Hide episode numbers';
                    describeControl('btn-episode-numbers', label);
                    showControls();
                });

                // Metadata panel
                document.getElementById('btn-metadata').addEventListener('click', toggleMetadata);
                document.getElementById('meta-close').addEventListener('click', () => closePanel('metadata-panel'));

                // Video ended
                video.addEventListener('ended', onVideoEnded);

                // Mouse move — show/hide controls
                let pointerX, pointerY;
                document.addEventListener('mousemove', event => {
                    // Browsers also send this event when the page changes beneath a still pointer.
                    if (event.screenX === pointerX && event.screenY === pointerY) return;
                    pointerX = event.screenX;
                    pointerY = event.screenY;
                    lastInputMode = 'pointer';
                    showControls();
                });
                document.addEventListener('pointerdown', () => { lastInputMode = 'pointer'; }, true);
                controls.addEventListener('focusin', showControls);
                controls.addEventListener('focusout', () => setTimeout(() => {
                    if (controls.classList.contains('visible')) showControls();
                }, 0));

                // Initially show controls, then auto-hide
                showControls();
            }

            function startPlayback(allowMuted = false) {
                const attempt = ++playAttempt;
                video.play().catch(error => {
                    if (attempt !== playAttempt) return;
                    if (allowMuted && error?.name === 'NotAllowedError' && !video.muted &&
                        (queue ? queue.isVideo(mediaData) : mediaData?.media_type !== 'audio')) {
                        video.muted = true;
                        updateVolumeIcon();
                        startPlayback();
                        return;
                    }
                    isPlaying = false;
                    updatePlayIcon();
                    showControls();
                });
            }

            function togglePlay() {
                if (video.paused) {
                    startPlayback();
                    flashIndicator('play');
                } else {
                    ++playAttempt;
                    video.pause();
                    isPlaying = false;
                    flashIndicator('pause');
                }
                updatePlayIcon();
            }

            function updatePlayIcon() {
                describeControl('btn-playpause', isPlaying ? 'Pause' : 'Play');
                const icon = document.getElementById('icon-play');
                if (isPlaying) {
                    icon.innerHTML = '<rect x="6" y="4" width="4" height="16" fill="currentColor"></rect><rect x="14" y="4" width="4" height="16" fill="currentColor"></rect>';
                } else {
                    icon.innerHTML = '<polygon points="5 3 19 12 5 21 5 3"></polygon>';
                }
            }

            function updateVolumeIcon() {
                const icon = document.getElementById('icon-volume');
                describeControl('btn-volume', video.muted ? 'Unmute' : 'Mute');
                if (video.muted || video.volume === 0) {
                    icon.innerHTML = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>';
                } else {
                    icon.innerHTML = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>';
                }
            }

            function flashIndicator(type) {
                if (type === 'play') {
                    centerIcon.innerHTML = '<polygon points="5 3 19 12 5 21 5 3"></polygon>';
                } else {
                    centerIcon.innerHTML = '<rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect>';
                }
                centerIndicator.classList.add('show');
                setTimeout(() => centerIndicator.classList.remove('show'), 500);
            }

            async function toggleFullscreen() {
                try {
                if (!document.fullscreenElement) {
                    if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
                    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
                } else {
                    await document.exitFullscreen();
                }
                } catch (_) { showControls(); }
            }

            function showControls() {
                controls.classList.add('visible');
                document.body.classList.add('controls-visible');
                clearTimeout(controlsTimeout);
                controlsTimeout = setTimeout(() => {
                    const keyboardFocus = lastInputMode === 'keyboard' && controls.contains(document.activeElement);
                    const tagging = document.getElementById('metadata-panel').matches?.('.open:focus-within');
                    if (isPlaying && !keyboardFocus && !tagging && !titleActions?.isOpen()) {
                        document.getElementById('metadata-panel').classList.remove('open');
                        document.getElementById('episode-sidebar').classList.remove('open');
                        controls.classList.remove('visible');
                        document.body.classList.remove('controls-visible');
                        // A hidden control or drawer must not keep the keyboard.
                        if (document.activeElement !== surface) focusPlayer();
                    }
                }, 3000);
            }

            function toggleMetadata() {
                const panel = document.getElementById('metadata-panel');
                panel.classList.toggle('open');

                if (panel.classList.contains('open') && mediaData) {
                    setupPlayerManageTools();
                    document.getElementById('meta-title').textContent = mediaData.title;
                    const items = document.getElementById('meta-items');
                    items.innerHTML = '';

                    const technical = mediaData.technical || {};
                    const fields = [
                        ['Duration', mediaData.duration],
                        ['Resolution', technical.resolution || mediaData.resolution],
                        ['Container', technical.container],
                        ['Video codec', technical.video_codec || mediaData.codec],
                        ['Frame rate', technical.frame_rate ? `${technical.frame_rate} fps` : null],
                        ['Bitrate', mediaData.bitrate],
                        ['File Size', mediaData.size],
                        ['Category', mediaData.category],
                        ['Filename', mediaData.filename],
                        ['Audio tracks', (technical.audio_tracks || []).map(track => [track.codec, track.language, track.channel_layout || (track.channels ? `${track.channels} ch` : ''), track.title].filter(Boolean).join(' · ')).join('\n')],
                        ['Subtitle tracks', (technical.subtitle_tracks || []).map(track => [track.codec, track.language, track.title].filter(Boolean).join(' · ')).join('\n')]
                    ];

                    const metadata = mediaData.metadata || {};
                    for (const [label, key] of [['Release year', 'year'], ['Genre', 'genre'], ['Director', 'director'], ['Cast', 'cast'], ['Rating', 'content_rating'], ['Language', 'language']]) {
                        const value = metadata[key];
                        if (value) fields.push([label, Array.isArray(value) ? value.join(', ') : value]);
                    }

                    if (mediaData.show) fields.unshift(['Show', mediaData.show]);
                    if (mediaData.season) fields.push(['Season', mediaData.season]);
                    if (mediaData.episode) fields.push(['Episode', mediaData.episode]);

                    fields.forEach(([label, value]) => {
                        if (value) {
                            const div = document.createElement('div');
                            div.className = 'meta-item';
                            div.innerHTML = `<span class="meta-label">${escapeHTML(label)}</span><span class="meta-value">${escapeHTML(String(value))}</span>`;
                            items.appendChild(div);
                        }
                    });
                }
            }

            let playerTags = [];
            let paintPlayerTags;

            async function loadPlayerTags(item) {
                const assigned = item.tags;
                const [tags, current] = await Promise.all([
                    requestJSON('/api/tags'), requestJSON('/api/media/' + encodeURIComponent(item.id)),
                ]);
                if (mediaData !== item) return;
                playerTags = tags;
                if (item.tags === assigned) item.tags = current.tags;
            }

            function playerTagOptions(item) {
                return {
                    getTags: () => playerTags, loadTags: () => loadPlayerTags(item),
                    onClose: showControls,
                };
            }

            function setupPlayerManageTools() {
                const item = mediaData;
                document.getElementById('player-rename').value = item.filename || '';
                paintPlayerTags = titleActions?.bindTagSummary({
                    row: document.getElementById('player-tags'),
                    reveal: document.getElementById('player-tag-reveal'),
                    status: document.getElementById('player-manage-status'),
                }, item, {
                    ...playerTagOptions(item),
                    active: () => mediaData === item && document.getElementById('metadata-panel').classList.contains('open'),
                });
            }

            function playerListTitle(item) {
                if (item.category !== 'series' || !item.show) return item;
                const episodes = allMedia.filter(entry =>
                    entry.category === 'series' && entry.show?.toLowerCase() === item.show.toLowerCase());
                return Sanflix.groupTitles(episodes)[0] || item;
            }

            function inMyList(title) {
                const ids = readStore('sanflix_favorites', []);
                return (title.episodes || [title]).some(episode => ids.includes(episode.id));
            }

            function updateTitleActions() {
                if (!saveTitleButton) return;
                saveTitleButton.disabled = tagsButton.disabled = !mediaData;
                saveTitleButton.setAttribute('aria-pressed', String(Boolean(mediaData && inMyList(playerListTitle(mediaData)))));
            }

            saveTitleButton?.addEventListener('click', () => {
                const item = mediaData;
                const wasOpen = titleActions.isOpen(saveTitleButton);
                titleActions.close(false);
                if (wasOpen || !item) return;

                const title = playerListTitle(item);
                const group = new Set((title.episodes || [title]).map(episode => episode.id));
                function save(value) {
                    const favorites = readStore('sanflix_favorites', []).filter(id => !group.has(id));
                    if (value) favorites.push(title.id);
                    writeStore('sanflix_favorites', favorites);
                    updateTitleActions();
                }
                if (!inMyList(title)) save(true);

                let channels = [];
                titleActions.openDestinations(saveTitleButton, {
                    trigger: saveTitleButton, ids: [item.id], getChannels: () => channels,
                    getSaved: () => inMyList(title), setSaved: save, onClose: showControls, restoreFocus: leavePopover,
                    async loadChannels() { channels = await requestJSON('/api/channels'); },
                });
            });

            tagsButton?.addEventListener('click', () => {
                const item = mediaData;
                if (!item) return;
                const paint = () => {
                    if (mediaData === item && document.getElementById('metadata-panel').classList.contains('open')) paintPlayerTags?.();
                };
                titleActions.toggleTags(tagsButton, item, {
                    ...playerTagOptions(item), restoreFocus: leavePopover, onChanged: paint, onLoaded: paint,
                });
            });

            window.addEventListener('storage', event => {
                if (event.key === 'sanflix_favorites' || event.key === null) updateTitleActions();
            });

            document.getElementById('player-rename-btn').addEventListener('click', async () => {
                try { await requestJSON(`/api/admin/media/${encodeURIComponent(mediaId)}/rename`, {method:'POST', body:{filename:document.getElementById('player-rename').value}}); document.getElementById('player-manage-status').textContent = 'File renamed.'; mediaData.filename = document.getElementById('player-rename').value; }
                catch (error) { document.getElementById('player-manage-status').textContent = error.message; }
            });

            // ─── Episodes ───
            function setupEpisodes() {
                const btnEpisodes = document.getElementById('btn-episodes');
                const btnNext = document.getElementById('btn-next');
                btnEpisodes.classList.toggle('hidden', mediaData.category !== 'series');
                btnNext.classList.toggle('hidden', Boolean(queue) || !findNextEpisode());
            }

            function findNextEpisode() {
                if (!mediaData?.show) return null;
                const showEps = allMedia.filter(m =>
                    m.category === 'series' &&
                    m.show && mediaData.show && m.show.toLowerCase() === mediaData.show.toLowerCase()
                ).sort((a, b) => {
                    if ((a.season || 0) !== (b.season || 0)) return (a.season || 0) - (b.season || 0);
                    return (a.episode || 0) - (b.episode || 0);
                });

                const idx = showEps.findIndex(e => e.id === mediaData.id);
                return idx >= 0 && idx < showEps.length - 1 ? showEps[idx + 1] : null;
            }

            function toggleEpisodeSidebar() {
                if (!mediaData?.show) return;
                const sidebar = document.getElementById('episode-sidebar');
                sidebar.classList.toggle('open');

                if (sidebar.classList.contains('open')) {
                    document.getElementById('ep-show-name').textContent = mediaData.show || '';
                    document.getElementById('ep-now-playing').textContent =
                        `Now playing: S${mediaData.season || '?'} E${mediaData.episode || '?'}`;

                    const showEps = allMedia.filter(m =>
                        m.category === 'series' &&
                        m.show && mediaData.show && m.show.toLowerCase() === mediaData.show.toLowerCase()
                    );

                    // Group by season
                    const seasons = {};
                    showEps.forEach(ep => {
                        const s = ep.season || 1;
                        if (!seasons[s]) seasons[s] = [];
                        seasons[s].push(ep);
                    });

                    const list = document.getElementById('ep-seasons-list');
                    list.innerHTML = '';

                    Object.keys(seasons).sort((a, b) => a - b).forEach(s => {
                        const group = document.createElement('div');
                        group.className = 'season-group';
                        group.innerHTML = `<div class="season-label">Season ${s}</div>`;

                        seasons[s].sort((a, b) => (a.episode || 0) - (b.episode || 0)).forEach(ep => {
                            const item = document.createElement('button');
                            item.className = 'ep-item' + (ep.id === mediaData.id ? ' active' : '');
                            item.innerHTML = `
                            <span class="ep-number">${ep.episode || '?'}</span>
                            <div class="ep-details">
                                <div class="ep-title">${escapeHTML(ep.title)}</div>
                                <div class="ep-duration">${ep.duration}</div>
                            </div>
                        `;
                            item.addEventListener('click', () => {
                                switchTitle(ep.id);
                            });
                            group.appendChild(item);
                        });

                        list.appendChild(group);
                    });
                }
            }

            function onVideoEnded() {
                if (itemLoading || !mediaData) return;
                finished = true;
                if (saveProgressTimer) clearTimeout(saveProgressTimer);
                saveProgressTimer = null;
                // Clear saved progress
                const progress = readStore('sanflix_progress', {});
                delete progress[mediaId];
                writeStore('sanflix_progress', progress);

                // Add to history
                addToHistory();

                // Give viewers a visible, cancellable transition to the next episode.
                let next = findNextEpisode();
                const replay = canStepShuffle(1);
                if (replay) next = allMedia.find(item => item.id === playbackQueue.trail[shuffleStep + 1]);
                else if (playbackQueue?.shuffled) next = queue.random(queueTitles(), mediaId, shuffledTitles);
                else if (playbackQueue && !playbackQueue.ids.includes(next?.id)) next = null;
                if (next) {
                    document.getElementById('up-next-label').textContent = 'UP NEXT';
                    document.getElementById('up-next').classList.remove('hidden');
                    document.getElementById('up-next-title').textContent = displayTitle({...next, show: null});
                    document.getElementById('up-next-play').textContent = 'Play next';
                    const playNext = () => {
                        clearTimeout(nextTimer);
                        if (replay) playAdjacent(1);
                        else switchTitle(next.id);
                    };
                    document.getElementById('up-next-play').onclick = playNext;
                    document.getElementById('up-next-cancel').onclick = () => {
                        clearTimeout(nextTimer); document.getElementById('up-next').classList.add('hidden');
                    };
                    nextTimer = setTimeout(playNext, 10000);
                } else {
                    document.getElementById('up-next-label').textContent = 'PLAYBACK FINISHED';
                    document.getElementById('up-next').classList.remove('hidden');
                    document.getElementById('up-next-title').textContent = 'Returning to your library…';
                    const returnButton = document.getElementById('up-next-play');
                    returnButton.textContent = 'Back to results';
                    returnButton.onclick = backToLibrary;
                    document.getElementById('up-next-cancel').textContent = 'Stay here';
                    document.getElementById('up-next-cancel').onclick = () => {
                        clearTimeout(nextTimer);
                        document.getElementById('up-next').classList.add('hidden');
                    };
                    nextTimer = setTimeout(backToLibrary, 10000);
                }
                showControls();
            }

            // ─── Progress & History ───
            function debouncedSaveProgress() {
                if (saveProgressTimer) return;
                saveProgressTimer = setTimeout(() => {
                    saveProgress();
                    saveProgressTimer = null;
                }, 5000);
            }

            function saveProgress() {
                if (!mediaData || finished || video.ended) return;
                if (readResumeMemory().mode === 'never') {
                    addToHistory();
                    return;
                }
                const duration = (isTranscoded && totalDuration) ? totalDuration : video.duration;
                if (!Number.isFinite(duration) || duration < 10) return;
                const progress = readStore('sanflix_progress', {});
                const realTime = isTranscoded ? streamOffset + video.currentTime : video.currentTime;
                progress[mediaId] = {
                    time: realTime,
                    duration: duration,
                    percent: (realTime / duration) * 100,
                    title: mediaData.title,
                    thumbnail: mediaData.thumbnail,
                    timestamp: Date.now()
                };
                writeStore('sanflix_progress', progress);

                // Also update history
                addToHistory();
            }

            function addToHistory() {
                const history = readStore('sanflix_history', []);
                const existing = history.findIndex(h => h.id === mediaId);
                if (existing >= 0) history.splice(existing, 1);
                history.unshift({
                    id: mediaId,
                    title: mediaData.title,
                    thumbnail: mediaData.thumbnail,
                    timestamp: Date.now()
                });
                // Keep last 50
                if (history.length > 50) history.length = 50;
                writeStore('sanflix_history', history);
            }

            // ─── Keyboard Shortcuts ───
            // Each key activates its control. The same table supplies the control's tooltip.
            const shortcutKeys = {
                'btn-back': 'Esc',
                'btn-playpause': 'K',
                'btn-rewind': '←',
                'btn-forward': '→',
                'btn-volume': 'M',
                'btn-previous-video': '[',
                'btn-next-video': ']',
                'btn-next': 'N',
                'btn-player-shuffle': 'R',
                'btn-player-save': 'C',
                'btn-player-tags': 'T',
                'btn-speed': 'S',
                'btn-episodes': 'E',
                'btn-episode-numbers': 'O',
                'btn-hls': 'H',
                'player-upscale': 'U',
                'btn-metadata': 'I',
                'btn-pip': 'P',
                'btn-fullscreen': 'F',
            };
            const controlForKey = new Map(Object.entries(shortcutKeys).map(([id, key]) => [key.toLowerCase(), id]));
            const ariaKeys = {'←': 'ArrowLeft', '→': 'ArrowRight', Esc: 'Escape', K: 'K Space'};

            function describeControl(id, label) {
                const button = document.getElementById(id);
                if (!button) return;
                const key = shortcutKeys[id];
                if (label) button.setAttribute('aria-label', label);
                else label = button.getAttribute?.('aria-label') || '';
                button.dataset.shortcut = key;
                button.setAttribute('aria-keyshortcuts', ariaKeys[key] || key);
                button.title = `${label} (${key})`;
            }

            function changeVolume(amount) {
                video.volume = Math.max(0, Math.min(1, video.volume + amount));
                document.getElementById('volume-slider').value = video.volume;
                updateVolumeIcon();
            }

            function setupKeyboard() {
                document.addEventListener('keydown', (e) => {
                    if (e.defaultPrevented || titleActions?.isOpen()) return;
                    lastInputMode = 'keyboard';
                    if (e.key === 'Tab') {
                        const wereHidden = !controls.classList.contains('visible');
                        showControls();
                        // Hidden controls cannot take focus, so the first Tab would otherwise land nowhere.
                        if (wereHidden) {
                            e.preventDefault();
                            document.getElementById('btn-playpause').focus();
                            return;
                        }
                    }
                    const preparing = document.getElementById('hls-panel').classList.contains('show');
                    if (e.key === 'Escape') {
                        if (preparing) closeHLSPanel();
                        else if (closePanel('metadata-panel') || closePanel('episode-sidebar')) return;
                        else if (e.target?.closest('input, select, textarea, button, [role="slider"]')) focusPlayer();
                        else if (document.fullscreenElement) document.exitFullscreen();
                        else backToLibrary();
                        return;
                    }
                    if (preparing || e.altKey || e.ctrlKey || e.metaKey ||
                        e.target?.closest('input:not([type="range"]), select, textarea, [contenteditable="true"], #pip-library')) return;
                    // Leave these keys to a control reached with Tab, and to scrolling inside an open drawer.
                    const native = e.target?.closest('.metadata-panel, .episode-sidebar') ? /^( |Arrow.*)$/
                        : e.target?.closest('input') ? /^Arrow/ : e.target?.closest('button') ? /^ $/ : null;
                    if (native?.test(e.key)) return;

                    const repeatable = {
                        ArrowLeft: () => seekTo(playbackPosition() - 10),
                        ArrowRight: () => seekTo(playbackPosition() + 10),
                        ArrowUp: () => changeVolume(0.1),
                        ArrowDown: () => changeVolume(-0.1),
                    }[e.key];
                    if (repeatable) {
                        e.preventDefault();
                        repeatable();
                        showControls();
                        return;
                    }
                    const button = document.getElementById(e.key === ' ' ? 'btn-playpause' : controlForKey.get(e.key.toLowerCase()));
                    if (!button || button.disabled || button.classList.contains('hidden')) return;
                    e.preventDefault();
                    if (e.repeat) return;
                    showControls();
                    button.click();
                });
            }

            // ─── Double-Tap to Seek ───
            function setupDoubleTapSeek() {
                const wrapper = document.getElementById('player-wrapper');
                const flashLeft = document.getElementById('seek-flash-left');
                const flashRight = document.getElementById('seek-flash-right');
                let clickTimer = null;
                let pendingSide = null;

                wrapper.addEventListener('click', (e) => {
                    // Ignore clicks on controls
                    if (e.target.closest('.player-controls') || e.target.closest('.ctrl-btn')) return;
                    // This click only dismisses the open Save or Tags popover.
                    if (titleActions?.isOpen()) return;

                    const rect = wrapper.getBoundingClientRect();
                    const x = e.clientX - rect.left;
                    const side = x < rect.width / 3 ? 'left' : x > rect.width * 2 / 3 ? 'right' : 'center';

                    if (clickTimer && pendingSide === side && side !== 'center') {
                        clearTimeout(clickTimer); clickTimer = null; pendingSide = null;
                        const current = (isTranscoded ? streamOffset : 0) + video.currentTime;
                        seekTo(current + (side === 'left' ? -10 : 10));
                        const flash = side === 'left' ? flashLeft : flashRight;
                        flash.classList.add('show'); setTimeout(() => flash.classList.remove('show'),400);
                        showControls();
                    } else {
                        clearTimeout(clickTimer); pendingSide = side;
                        clickTimer = setTimeout(() => { clickTimer = null; pendingSide = null; togglePlay(); showControls(); },250);
                    }
                });
            }

            // ─── Utility ───
            function formatTime(seconds) {
                if (!seconds || isNaN(seconds)) return '0:00';
                const h = Math.floor(seconds / 3600);
                const m = Math.floor((seconds % 3600) / 60);
                const s = Math.floor(seconds % 60);
                if (h > 0) {
                    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
                }
                return `${m}:${s.toString().padStart(2, '0')}`;
            }

            // ─── HLS Streaming ───────────────────────────────────────────────
            // HLS works over Cloudflare tunnels because it uses small individual
            // HTTP requests instead of one massive chunked streaming response.

            function openHLSPanel() {
                const panel = document.getElementById('hls-panel');
                panel.classList.add('show');
                // Reset to initial state
                if (hlsPollTimer) clearInterval(hlsPollTimer);
                hlsPollTimer = null;
                document.getElementById('hls-panel-title').textContent = 'Prepared playback';
                document.getElementById('hls-panel-desc').textContent =
                    'Prepare this video once to avoid live conversion while watching. This also works locally. Completed conversions are reused.';
                document.getElementById('btn-hls-start').onclick = startHLS;
                document.getElementById('btn-hls-start').disabled = false;
                document.getElementById('btn-hls-start').textContent = '▶ Start Converting';
                document.getElementById('hls-progress-bar').style.display = 'none';
                document.getElementById('hls-progress-fill').style.width = '0%';
                document.getElementById('hls-progress-fill').classList.remove('done');
                document.getElementById('hls-status-text').textContent = '';
                // Check if already converting/ready
                checkHLSStatus(false);
            }

            function closeHLSPanel() {
                const panel = document.getElementById('hls-panel');
                if (panel.classList.contains('show')) focusPlayer();
                panel.classList.remove('show');
                if (hlsPollTimer) clearInterval(hlsPollTimer);
            }

            async function startHLS() {
                const audio = selectedAudio;
                const generation = audioRequest;
                const btn = document.getElementById('btn-hls-start');
                btn.disabled = true;
                btn.textContent = '⏳ Starting...';
                document.getElementById('hls-status-text').textContent = 'Requesting conversion...';
                document.getElementById('hls-progress-bar').style.display = 'block';
                document.getElementById('hls-progress-fill').style.width = '5%';

                try {
                    const data = await requestJSON('/api/hls/start/' + mediaId + audioQuery(audio), {method: 'POST'});
                    if (audio !== selectedAudio || generation !== audioRequest) return;

                    if (data.status === 'ready') {
                        playHLS(data.playlist);
                        return;
                    }

                    // Start polling for progress
                    document.getElementById('hls-panel-title').textContent = 'Converting...';
                    document.getElementById('hls-panel-desc').textContent =
                        'Preparing your video. Long or 4K movies can take a while. Playback will start when the complete stream is ready.';
                    btn.textContent = 'Converting...';

                    if (hlsPollTimer) clearInterval(hlsPollTimer);
                    hlsPollTimer = setInterval(pollHLSStatus, 3000);

                } catch (err) {
                    if (audio !== selectedAudio || generation !== audioRequest) return;
                    btn.disabled = false;
                    btn.textContent = '▶ Start Converting';
                    document.getElementById('hls-status-text').textContent = 'Error: ' + err.message;
                }
            }

            async function checkHLSStatus(autoPlay) {
                const audio = selectedAudio;
                const generation = audioRequest;
                try {
                    const data = await requestJSON('/api/hls/status/' + mediaId + audioQuery(audio));
                    if (audio !== selectedAudio || generation !== audioRequest) return;
                    if (data.status === 'ready') {
                        document.getElementById('hls-panel-title').textContent = 'Ready to Stream!';
                        document.getElementById('hls-panel-desc').textContent =
                            'Conversion complete. Click Play to start watching in HLS mode.';
                        document.getElementById('btn-hls-start').textContent = '▶ Play (HLS)';
                        document.getElementById('btn-hls-start').disabled = false;
                        document.getElementById('btn-hls-start').onclick = () => {
                            if (audio === selectedAudio && generation === audioRequest) playHLS(data.playlist);
                        };
                        document.getElementById('hls-progress-bar').style.display = 'block';
                        document.getElementById('hls-progress-fill').style.width = '100%';
                        document.getElementById('hls-progress-fill').classList.add('done');
                        if (autoPlay) playHLS(data.playlist);
                    } else if ((data.status === 'processing' || data.status === 'queued')) {
                        // Already running — update UI
                        document.getElementById('hls-panel-title').textContent = 'Converting...';
                        document.getElementById('hls-panel-desc').textContent =
                            `FFmpeg is processing. ${data.segments_ready || 0} segments ready so far. Please wait...`;
                        document.getElementById('btn-hls-start').textContent = 'Converting...';
                        document.getElementById('btn-hls-start').disabled = true;
                        document.getElementById('hls-progress-bar').style.display = 'block';
                        document.getElementById('hls-progress-fill').style.width =
                            Math.min(95, 10 + (data.segments_ready || 0) * 2) + '%';
                        if (hlsPollTimer) clearInterval(hlsPollTimer);
                        hlsPollTimer = setInterval(pollHLSStatus, 3000);
                    }
                } catch(error) {
                    if (audio !== selectedAudio || generation !== audioRequest) return;
                    if (hlsPollTimer) clearInterval(hlsPollTimer);
                    document.getElementById('hls-status-text').textContent = error.message;
                    document.getElementById('btn-hls-start').disabled = false;
                }
            }

            async function pollHLSStatus() {
                const audio = selectedAudio;
                const generation = audioRequest;
                try {
                    const data = await requestJSON('/api/hls/status/' + mediaId + audioQuery(audio));
                    if (audio !== selectedAudio || generation !== audioRequest) return;

                    if (data.status === 'ready') {
                        clearInterval(hlsPollTimer);
                        hlsPollTimer = null;
                        // Auto-play HLS
                        playHLS(data.playlist);
                    } else if ((data.status === 'processing' || data.status === 'queued')) {
                        const segs = data.segments_ready || 0;
                        const elapsed = data.elapsed_seconds || 0;
                        document.getElementById('hls-status-text').textContent =
                            `${segs} segments ready · ${Math.floor(elapsed/60)}m ${elapsed%60}s elapsed`;
                        document.getElementById('hls-progress-fill').style.width =
                            Math.min(95, 10 + segs * 2) + '%';
                    } else if (data.status === 'error') {
                        clearInterval(hlsPollTimer);
                        document.getElementById('hls-status-text').textContent =
                            data.error || 'Conversion failed. Please retry.';
                        document.getElementById('btn-hls-start').disabled = false;
                        document.getElementById('btn-hls-start').textContent = '▶ Retry';
                    }
                } catch(error) {
                    if (audio !== selectedAudio || generation !== audioRequest) return;
                    if (hlsPollTimer) clearInterval(hlsPollTimer);
                    document.getElementById('hls-status-text').textContent = error.message;
                    document.getElementById('btn-hls-start').disabled = false;
                }
            }

            function supportsHLS() {
                return Boolean(video.canPlayType('application/vnd.apple.mpegurl') ||
                    (window.Hls && Hls.isSupported()));
            }

            function playHLS(playlistUrl, startTime = null, autoplay = true, upscale = false) {
                ++playAttempt;
                const position = startTime === null
                    ? (isTranscoded ? streamOffset : 0) + (video.currentTime || 0) : startTime;
                closeHLSPanel();
                if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
                hlsMode = true;
                setUpscaleActive(upscale);
                autoplayAfterLoad = autoplay;
                isTranscoded = false;
                finished = false;
                streamOffset = 0;
                pendingResume = Math.max(0, position);
                document.getElementById('btn-hls').classList.add('hls-active');
                document.getElementById('playback-mode').textContent = upscale ? 'Upscaled 1080p' : 'Prepared playback · HLS';
                loading.classList.remove('hidden');
                setLoadingHint('Loading your stream...');
                video.pause();
                video.removeAttribute('src');
                video.load();
                // Native HLS works even if the JavaScript library is unavailable.
                if (video.canPlayType('application/vnd.apple.mpegurl')) {
                    video.src = playlistUrl;
                    if (autoplay) startPlayback(true);
                } else if (window.Hls && Hls.isSupported()) {
                    hlsInstance = new Hls({maxBufferLength: 30, maxMaxBufferLength: 60,
                        enableWorker: true, lowLatencyMode: false, startPosition: pendingResume});
                    const stream = hlsInstance;
                    hlsInstance.loadSource(playlistUrl);
                    hlsInstance.attachMedia(video);
                    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
                        if (autoplay && hlsInstance === stream) startPlayback(true);
                    });
                    hlsInstance.on(Hls.Events.ERROR, (event, data) => {
                        if (data.fatal && hlsInstance === stream) {
                            if (activeUpscale) {
                                fallBackFromUpscaling();
                                return;
                            }
                            setLoadingHint('Unable to load this stream. Return to the library and retry.');
                            loading.classList.remove('hidden');
                        }
                    });
                } else {
                    setLoadingHint('Streaming support is unavailable. Reload this page or try another browser.');
                }
            }

            // Save on page exit
            window.addEventListener('beforeunload', () => {
                saveProgress();
                if (hlsInstance) hlsInstance.destroy();
            });

            // ─── Expose HLS functions to global scope ───
            // Required because the HTML buttons use onclick="startHLS()" which
            // needs window-level access — these are defined inside the IIFE above.
            window.startHLS = startHLS;
            window.openHLSPanel = openHLSPanel;
            window.closeHLSPanel = closeHLSPanel;

            // ─── Init ───
            if (queue) {
                pip = window.SanflixPipController?.create(video, () => returnTo, (id, key, url, upscale) => {
                    queueKey = key || '';
                    playbackQueue = queue.recall(queueKey);
                    returnTo = url;
                    switchTitle(id, upscale, true);
                    if (mediaData) updateQueueControls();
                });
            }
            startTrail(mediaId);
            if (queue) window.addEventListener('popstate', restoreTitle);
            init(mediaId, new URLSearchParams(location.search).get('upscale') === '1080');
        })();
