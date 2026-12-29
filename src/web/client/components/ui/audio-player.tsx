import { useEffect, useRef, useState, type CSSProperties } from "react";
import { IconChevronDown, IconPlayerPauseFilled, IconPlayerPlayFilled, IconVolume, IconVolumeOff } from "@tabler/icons-react";
import { useSharedStrings } from "../../i18n.js";

const speeds = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const progress = (value: number) => ({ "--progress": `${Math.min(value, 1) * 100}%` }) as CSSProperties;
const twoDigits = (n: number) => String(Math.floor(n)).padStart(2, "0");
function audioTime(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const prefix = minutes >= 60 ? `${Math.floor(minutes / 60)}:${twoDigits(minutes % 60)}` : minutes;
  return `${prefix}:${twoDigits(seconds % 60)}`;
}

// Some browsers leave volume to the device and silently ignore assignments.
function changeVolume(node: HTMLAudioElement, level: number) {
  try {
    node.volume = level;
    return Math.abs(node.volume - level) < 0.001;
  } catch {
    return false;
  }
}

/** Shared playback controls for an authenticated blob. A Telegram voice note keeps its compact waveform. */
export function AudioPlayer({ url, label, voice, onError }: {
  url: string; label: string; voice: boolean; onError: () => void;
}) {
  const t = useSharedStrings();
  const player = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [volume, setVolume] = useState(1);
  const [adjustable, setAdjustable] = useState(() => typeof document === "undefined" || changeVolume(document.createElement("audio"), 0.5));
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  useEffect(() => {
    const node = player.current;
    return () => node?.pause();
  }, []);

  const toggle = () => {
    const node = player.current;
    if (!node) return;
    if (node.paused) void node.play().catch(error => {
      // A second click or a view change can pause playback before play() resolves.
      if (error.name !== "AbortError") onError();
    });
    else node.pause();
  };
  const toggleMute = () => {
    const node = player.current;
    if (!node) return;
    if (adjustable && !node.volume) {
      if (!changeVolume(node, 1)) return setAdjustable(false);
      node.muted = false;
    } else node.muted = !node.muted;
  };
  const updateDuration = () => {
    const seconds = player.current?.duration;
    setDuration(seconds && Number.isFinite(seconds) ? seconds : 0);
  };
  const level = muted ? 0 : volume;
  const silent = muted || (adjustable && volume === 0);
  const seek = <input type="range" min={0} max={duration} step={0.1} value={Math.min(time, duration)} disabled={!duration}
    style={progress(duration ? time / duration : 0)} aria-label={t.seekAudio} aria-valuetext={audioTime(time)} onChange={event => {
      const value = event.currentTarget.valueAsNumber;
      if (player.current) player.current.currentTime = value;
      setTime(value);
    }} />;
  return <div className={voice ? "voice-player" : "audio-player"} role="group" aria-label={label}>
    <audio ref={player} hidden preload="metadata" src={url} onError={onError}
      onLoadedMetadata={updateDuration} onDurationChange={updateDuration} onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
      onVolumeChange={({ currentTarget }) => { setVolume(currentTarget.volume); setMuted(currentTarget.muted); }}
      onRateChange={event => setSpeed(event.currentTarget.playbackRate)}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}>{t.audioUnsupported}</audio>
    <button className="audio-toggle" type="button" onClick={toggle} aria-label={playing ? t.pauseAudio : t.playAudio}>
      {playing ? <IconPlayerPauseFilled size={17} aria-hidden="true" /> : <IconPlayerPlayFilled size={17} aria-hidden="true" />}
    </button>
    {voice ? <div className="voice-track">
      {seek}
      <span aria-hidden="true">{Array.from({ length: 48 }, (_, i) =>
        <i key={i} className={duration && i / 48 < time / duration ? "played" : undefined}
          style={{ height: `${16 + 84 * Math.abs(Math.sin(i * .37) * Math.cos(i * 1.13))}%` }} />)}</span>
    </div> : seek}
    <div className="audio-options">
      <span className="audio-time">{voice && duration ? audioTime(Math.max(0, duration - time))
        : <>{audioTime(time)} <span>/ {duration ? audioTime(duration) : "–:––"}</span></>}</span>
      <button type="button" className="audio-mute" aria-label={silent ? t.unmuteAudio : t.muteAudio} onClick={toggleMute}>
        {silent ? <IconVolumeOff size={17} aria-hidden="true" /> : <IconVolume size={17} aria-hidden="true" />}
      </button>
      {!voice && adjustable && <input type="range" min={0} max={1} step={0.01} value={level} aria-label={t.audioVolume}
        style={progress(level)} aria-valuetext={`${Math.round(level * 100)}%`} onChange={event => {
          if (!player.current) return;
          if (!changeVolume(player.current, event.currentTarget.valueAsNumber)) return setAdjustable(false);
          player.current.muted = false;
        }} />}
      <label className="audio-speed">
        <select aria-label={t.audioSpeed} value={speed} onChange={event => {
          if (player.current) player.current.playbackRate = Number(event.currentTarget.value);
        }}>
          {speeds.map(rate => <option key={rate} value={rate}>{rate}×</option>)}
        </select>
        <IconChevronDown aria-hidden="true" size={12} />
      </label>
    </div>
  </div>;
}
