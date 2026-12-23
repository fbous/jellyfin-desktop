(function() {
let fadeTimeout;
function fade(instance, elem, startingVolume) {
    instance._isFadingOut = true;

    // Need to record the starting volume on each pass rather than querying elem.volume
    // This is due to iOS safari not allowing volume changes and always returning the system volume value
    const newVolume = Math.max(0, startingVolume - 15);
    console.debug('fading volume to ' + newVolume);
    api.player.setVolume(newVolume);

    if (newVolume <= 0) {
        instance._isFadingOut = false;
        return Promise.resolve();
    }

    return new Promise(function (resolve, reject) {
        cancelFadeTimeout();
        fadeTimeout = setTimeout(function () {
            fade(instance, null, newVolume).then(resolve, reject);
        }, 100);
    });
}

function cancelFadeTimeout() {
    const timeout = fadeTimeout;
    if (timeout) {
        clearTimeout(timeout);
        fadeTimeout = null;
    }
}

function clampVolume(val) {
    return Math.min(100, Math.max(0, Math.round(val)));
}

// How long before the end of a track the next one is queued for gapless playback
const QUEUE_NEXT_MS = 30000;
// How long a gapless track may play before the web client has to have picked it up
const ADOPT_TIMEOUT_MS = 20000;

class mpvAudioPlayer {
    constructor({ events, appHost, appSettings, toast, playbackManager, ServerConnections }) {
        const self = this;

        self.events = events;
        self.appHost = appHost;
        self.appSettings = appSettings;

        self.name = 'MPV Audio Player';
        self.type = 'mediaplayer';
        self.id = 'mpvaudioplayer';
        self.syncPlayWrapAs = 'htmlaudioplayer';
        self.useServerPlaybackInfoForAudio = true;

        self._duration = undefined;
        self._currentTime = undefined;
        self._paused = false;
        self._waiting = false;
        self._volume = clampVolume(self.getSavedVolume() * 100);
        self._playRate = 1;
        self._hasConnection = false;
        self._bufferedRanges = [];
        // Track queued in mpv after the current one: { id, mediaSourceId }.
        // mediaSourceId is unset until (and unless) the track was really queued.
        self._next = null;
        // Queued track mpv has moved on to, but which the web client hasn't requested yet
        self._advanced = null;

        self.play = (options) => {
            if (adoptAdvancedTrack(options)) {
                return Promise.resolve();
            }

            clearAdvanced();
            self._next = null; // load() clears the queue
            self._started = false;
            self._timeUpdated = false;
            self._waiting = false;
            self._currentTime = null;
            self._duration = undefined;
            self._bufferedRanges = [];

            const player = window.api.player;
            if (!self._hasConnection) {
                self._hasConnection = true;
                player.playing.connect(onPlaying);
                player.positionUpdate.connect(onTimeUpdate);
                player.finished.connect(onEnded);
                player.updateDuration.connect(onDuration);
                player.error.connect(onError);
                player.paused.connect(onPause);
                player.buffering.connect(onWaiting);
                player.bufferedRangesUpdated.connect(onBufferedRangesUpdated);
                player.nextTrackStarted?.connect(onNextTrackStarted);
            }

            return setCurrentSrc(options);
        };

        function setCurrentSrc(options) {
            return new Promise((resolve) => {
                const val = options.url;
                self._currentSrc = val;
                console.debug('playing url: ' + val);

                // Convert to seconds
                const ms = (options.playerStartPositionTicks || 0) / 10000;
                self._currentPlayOptions = options;

                window.api.player.load(val,
                    { startMilliseconds: ms, autoplay: true },
                    getMetadata(options.item),
                    '#1',
                    '',
                    resolve);
            });
        }

        // Gapless playback: the next track is queued in mpv shortly before the current one
        // ends, and mpv continues with it on its own. The web client is then told that the
        // current track ended as usual. When it responds by playing the next track, that
        // track is already running and only has to be adopted instead of being loaded.
        function updateNextTrack() {
            const player = window.api.player;
            if (!player.queueNextTrack || !self._currentSrc || self._advanced
                || !self._duration || self._duration - self._currentTime > QUEUE_NEXT_MS) {
                return;
            }

            // Called on every time update, so this also picks up changes to the play queue.
            // In SyncPlay groups, the server decides when the next track starts.
            const item = playbackManager?.syncPlayEnabled ? null
                : playbackManager?._playQueueManager?.getNextItemInfo()?.item;
            const id = item?.PlaylistItemId;
            if (id === self._next?.id) {
                return;
            }

            if (self._next) {
                player.clearQueue();
                self._next = null;
            }

            if (!id || item.MediaType !== 'Audio' || !item.ServerId || !item.Id) {
                return;
            }

            const next = { id };
            self._next = next;
            getDirectPlaySource(item).then((source) => {
                // Skip if stopped or replaced in the meantime
                if (!source || self._next !== next) {
                    return;
                }

                next.mediaSourceId = source.id;
                console.debug('queueing next url: ' + source.url);
                player.queueNextTrack(id, source.url, getMetadata(item));
            }).catch((err) => {
                console.warn('could not queue the next track', err);
            });
        }

        // Only original files are queued. Transcoding sessions are tied to the playback info
        // the web client requests itself when it starts a track.
        async function getDirectPlaySource(item) {
            const apiClient = ServerConnections.getApiClient(item.ServerId);
            const info = await apiClient.getPlaybackInfo(item.Id, {
                UserId: apiClient.getCurrentUserId(),
                StartTimeTicks: 0,
                IsPlayback: true,
                AutoOpenLiveStream: false,
                MaxStreamingBitrate: playbackManager.getMaxStreamingBitrate(self)
            }, await self.getDeviceProfile(item));

            const sources = info.MediaSources || [];
            const source = sources.find((s) => s.Id === item.Id) || sources[0];
            if (!source?.SupportsDirectPlay || source.Protocol !== 'File' || !source.Container) {
                return null;
            }

            const params = {
                Static: true,
                mediaSourceId: source.Id,
                deviceId: apiClient.deviceId(),
                ApiKey: apiClient.accessToken()
            };
            if (source.ETag) {
                params.Tag = source.ETag;
            }

            return {
                id: source.Id,
                url: apiClient.getUrl(`Audio/${item.Id}/stream.${source.Container.toLowerCase()}`, params)
            };
        }

        function onNextTrackStarted(id) {
            // Ignore if something else was loaded in the meantime
            if (!self._currentSrc || self._next?.id !== id) {
                return;
            }

            self._advanced = self._next;
            self._next = null;
            self._advanced.timeout = setTimeout(() => {
                console.warn('gapless track was not picked up, stopping');
                clearAdvanced();
                window.api.player.stop();
            }, ADOPT_TIMEOUT_MS);

            self.onEndedInternal();
            self._duration = undefined;
            self._bufferedRanges = [];
        }

        function clearAdvanced() {
            clearTimeout(self._advanced?.timeout);
            self._advanced = null;
        }

        function adoptAdvancedTrack(options) {
            const advanced = self._advanced;
            if (!advanced || options.item?.PlaylistItemId !== advanced.id
                || options.mediaSource?.Id !== advanced.mediaSourceId
                || options.playMethod !== 'DirectPlay' || options.playerStartPositionTicks) {
                return false;
            }

            console.debug('continuing gaplessly: ' + options.url);
            clearAdvanced();
            self._currentSrc = options.url;
            self._currentPlayOptions = options;

            // mpv never stopped playing, so there is no signal to forward. Wait for the web
            // client to finish its playback start handling, like it would be when loading.
            setTimeout(() => {
                if (self._currentPlayOptions === options && !self._paused) {
                    self.events.trigger(self, 'playing');
                }
            }, 0);
            return true;
        }

        function getMetadata(item) {
            return {type: 'music', headers: {'User-Agent': jmpInfo.userAgent}, metadata: item, media: {}};
        }

        self.onEndedInternal = () => {
            const stopInfo = {
                src: self._currentSrc
            };

            self.events.trigger(self, 'stopped', [stopInfo]);

            self._currentTime = null;
            self._currentSrc = null;
            self._currentPlayOptions = null;
        };

        self.stop = (destroyPlayer) => {
            cancelFadeTimeout();

            if (self._next) {
                self._next = null;
                window.api.player.clearQueue();
            }

            // The web client stops the previous track (destroyPlayer = false) before it plays
            // the next one, which must not interrupt the gapless track.
            if (self._advanced && destroyPlayer) {
                self.destroy();
                return Promise.resolve();
            }

            const src = self._currentSrc;

            if (src) {
                if (!destroyPlayer) {
                    self.pause();
                    self.onEndedInternal();
                    return Promise.resolve();
                }

                const originalVolume = self._volume;

                return fade(self, null, self._volume).then(function () {
                    self.pause();
                    self.setVolume(originalVolume, false);

                    self.onEndedInternal();
                    self.destroy();
                });
            }
            return Promise.resolve();
        };

        self.destroy = () => {
            clearAdvanced();
            self._next = null;
            window.api.player.stop();

            const player = window.api.player;
            self._hasConnection = false;
            self._waiting = false;
            player.playing.disconnect(onPlaying);
            player.positionUpdate.disconnect(onTimeUpdate);
            player.finished.disconnect(onEnded);
            self._duration = undefined;
            player.updateDuration.disconnect(onDuration);
            player.error.disconnect(onError);
            player.paused.disconnect(onPause);
            player.buffering.disconnect(onWaiting);
            player.bufferedRangesUpdated.disconnect(onBufferedRangesUpdated);
            player.nextTrackStarted?.disconnect(onNextTrackStarted);
            self._bufferedRanges = [];
        };

        function onDuration(duration) {
            self._duration = duration;
        }

        function onEnded() {
            if (self._advanced) {
                // Ended before the web client requested it. It will be loaded normally.
                clearAdvanced();
                return;
            }

            self.onEndedInternal();
        }

        function onTimeUpdate(time) {
            // Don't trigger events after user stop
            if (!self._isFadingOut) {
                self._currentTime = time;
                if (!self._advanced) {
                    self.events.trigger(self, 'timeupdate');
                    updateNextTrack();
                }
            }
        }

        function onPlaying() {
            if (!self._started) {
                self._started = true;

                const volume = clampVolume(self.getSavedVolume() * 100);
                self.setVolume(volume, volume != self._volume);
            }

            self.setPlaybackRate(self.getPlaybackRate());

            self._waiting = false;

            if (self._advanced) {
                self._paused = false;
                return;
            }

            if (self._paused) {
                self._paused = false;
                self.events.trigger(self, 'unpause');
            }

            self.events.trigger(self, 'playing');
        }

        function onPause() {
            self._waiting = false;
            self._paused = true;
            self.events.trigger(self, 'pause');
        }

        function onWaiting() {
            if (!self._waiting && !self._advanced) {
                self._waiting = true;
                self.events.trigger(self, 'waiting');
            }
        }

        function onBufferedRangesUpdated(ranges) {
            self._bufferedRanges = ranges;
        }

        function onError(error) {
            console.error(`media error: ${error}`);
            if (self._advanced) {
                // Let the web client load it normally, which reports the error if it persists
                clearAdvanced();
                return;
            }

            toast(`media error: ${error}`);

            self.events.trigger(self, 'error', [
                {
                    type: 'mediadecodeerror'
                }
            ]);
        }
    }

    getSavedVolume() {
        return this.appSettings.get('volume') || 1;
    }

    currentSrc() {
        return this._currentSrc;
    }

    canPlayMediaType(mediaType) {
        return (mediaType || '').toLowerCase() === 'audio';
    }

    getDeviceProfile(item, options) {
        if (this.appHost.getDeviceProfile) {
            return this.appHost.getDeviceProfile(item, options);
        }

        return {};
    }

    currentTime(val) {
        if (val != null) {
            window.api.player.seekTo(val);
            return;
        }

        return this._currentTime;
    }

    currentTimeAsync() {
        return new Promise((resolve) => {
            window.api.player.getPosition(resolve);
        });
    }

    duration() {
        if (this._duration) {
            return this._duration;
        }

        return null;
    }

    seekable() {
        return Boolean(this._duration);
    }

    getBufferedRanges() {
        return this._bufferedRanges;
    }

    pause() {
        window.api.player.pause();
    }

    // This is a retry after error
    resume() {
        this._paused = false;
        window.api.player.play();
    }

    unpause() {
        window.api.player.play();
    }

    paused() {
        return this._paused;
    }

    setPlaybackRate(value) {
        this._playRate = value;
        window.api.player.setPlaybackRate(value * 1000);

        if (window.api && window.api.player) {
            window.api.player.notifyRateChange(value);
        }
    }

    getPlaybackRate() {
        return this._playRate;
    }

    getSupportedPlaybackRates() {
        return [{
            name: '0.5x',
            id: 0.5
        }, {
            name: '0.75x',
            id: 0.75
        }, {
            name: '1x',
            id: 1.0
        }, {
            name: '1.25x',
            id: 1.25
        }, {
            name: '1.5x',
            id: 1.5
        }, {
            name: '1.75x',
            id: 1.75
        }, {
            name: '2x',
            id: 2.0
        }];
    }

    saveVolume(value) {
        if (value) {
            this.appSettings.set('volume', value);
        }
    }

    setVolume(val, save = true) {
        val = Number(val);
        if (!isNaN(val)) {
            val = clampVolume(val);
            this._volume = val;
            if (save) {
                this.saveVolume((val || 100) / 100);
                this.events.trigger(this, 'volumechange');
            }
            window.api.player.setVolume(val);
        }
    }

    getVolume() {
        return clampVolume(this._volume ?? 100);
    }

    volumeUp() {
        this.setVolume(Math.min(this.getVolume() + 2, 100));
    }

    volumeDown() {
        this.setVolume(Math.max(this.getVolume() - 2, 0));
    }

    setMute(mute, triggerEvent = true) {
        this._muted = mute;
        window.api.player.setMuted(mute);
        if (triggerEvent) {
            this.events.trigger(this, 'volumechange');
        }
    }

    isMuted() {
        return this._muted;
    }

    supports(feature) {
        if (!supportedFeatures) {
            supportedFeatures = getSupportedFeatures();
        }

        return supportedFeatures.indexOf(feature) !== -1;
    }
}

let supportedFeatures;

function getSupportedFeatures() {
    return ['PlaybackRate'];
}

window._mpvAudioPlayer = mpvAudioPlayer;
})();
