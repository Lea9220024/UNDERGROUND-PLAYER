import { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AudioLines, Disc3, Folder, Heart, Music2, Pause, Play, Plus, Search, SkipBack, SkipForward, SlidersHorizontal, Volume2, X, Pencil, Shuffle, Repeat, FileText, Activity, ListMusic, ArrowUp, ArrowDown, Trash2, Library, ScanSearch, HardDriveDownload, HardDriveUpload, Tags } from 'lucide-react';

import type { Track } from './types/track';
import { deleteTracks, getTracks, putTrack, putTracks, replaceAllTracks } from './storage/musicLibrary';
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
};

type Section = 'all' | 'favorites' | 'folders' | 'tags';
type Playlist = { id: string; name: string; trackIds: string[]; createdAt: number; updatedAt: number };
type EqPreset = { id: string; name: string; values: number[] };
type DuplicateGroup = { hash: string; tracks: Track[] };
const BUILTIN_EQ_PRESETS: EqPreset[] = [
  { id: 'flat', name: 'Flat', values: [0, 0, 0, 0, 0] },
  { id: 'bass', name: 'Bass Boost', values: [6, 4, 1, 0, 1] },
  { id: 'rock', name: 'Rock', values: [4, 2, -1, 3, 5] },
  { id: 'pop', name: 'Pop', values: [-1, 2, 4, 3, 1] },
  { id: 'classical', name: 'Classical', values: [4, 2, -1, 2, 4] },
  { id: 'jazz', name: 'Jazz', values: [3, 2, 0, 2, 3] },
  { id: 'vocal', name: 'Vocal', values: [-2, 0, 3, 4, 2] }
];
const EQ_PRESETS_KEY = 'underground-eq-presets';
const EQ_ACTIVE_PRESET_KEY = 'underground-eq-active-preset';
const PLAYLISTS_KEY = 'underground-playlists';
function readCustomEqPresets(): EqPreset[] {
  try {
    const raw = localStorage.getItem(EQ_PRESETS_KEY);
    const saved = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(saved)) return [];
    return saved.filter((item: unknown): item is EqPreset => !!item && typeof item === 'object' && typeof (item as EqPreset).id === 'string' && typeof (item as EqPreset).name === 'string' && Array.isArray((item as EqPreset).values) && (item as EqPreset).values.length === 5 && (item as EqPreset).values.every(value => typeof value === 'number' && Number.isFinite(value))).map((item: EqPreset) => ({ ...item, values: item.values.map(value => Math.max(-12, Math.min(12, value))) }));
  } catch { return []; }
}
const PLAYBACK_POSITION_KEY = 'underground-last-playback';
type SavedPlayback = { trackId: string; position: number };
const audioTypes = /\.(mp3|m4a|aac|wav|flac|ogg|opus|webm)$/i;
const fmt = (n: number) => `${Math.floor((n || 0) / 60)}:${String(Math.floor((n || 0) % 60)).padStart(2, '0')}`;
const parseTags = (value: string) => Array.from(new Map(value.split(',').map(tag => tag.trim()).filter(Boolean).map(tag => [tag.toLocaleLowerCase(), tag])).values());
type PlaybackSettings = { volume: number; shuffle: boolean; repeat: boolean };
const readPlaybackSettings = (): PlaybackSettings => {
  try {
    const raw = localStorage.getItem('underground-playback-settings');
    if (!raw) return { volume: 0.85, shuffle: false, repeat: false };
    const saved = JSON.parse(raw) as Partial<PlaybackSettings>;
    return {
      volume: typeof saved.volume === 'number' && Number.isFinite(saved.volume) ? Math.max(0, Math.min(1, saved.volume)) : 0.85,
      shuffle: typeof saved.shuffle === 'boolean' ? saved.shuffle : false,
      repeat: typeof saved.repeat === 'boolean' ? saved.repeat : false
    };
  } catch { return { volume: 0.85, shuffle: false, repeat: false }; }
};

function parseLrc(raw: string) {
  return raw.split(/\r?\n/).map(line => {
    const match = line.match(/^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\](.*)$/);
    if (!match) return null;
    const seconds = Number(match[1]) * 60 + Number(match[2]) + Number(`0.${match[3] || '0'}`);
    return { seconds, text: match[4].trim() };
  }).filter((x): x is { seconds: number; text: string } => !!x).sort((a, b) => a.seconds - b.seconds);
}


function encodeSynchsafe(size: number): Uint8Array {
  return new Uint8Array([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]);
}
function createTextFrame(id: string, value: string): Uint8Array {
  const text = new TextEncoder().encode(value);
  const frame = new Uint8Array(10 + text.length + 1);
  frame.set(new TextEncoder().encode(id), 0);
  frame.set(encodeSynchsafe(text.length + 1), 4);
  frame[10] = 3; // UTF-8, ID3v2.4
  frame.set(text, 11);
  return frame;
}
async function createMp3WithId3(blob: Blob, metadata: { title: string; artist: string; album: string }): Promise<Blob> {
  const original = new Uint8Array(await blob.arrayBuffer());
  let audioStart = 0;
  let audioEnd = original.length;
  if (original.length >= 10 && original[0] === 0x49 && original[1] === 0x44 && original[2] === 0x33) {
    const tagSize = ((original[6] & 0x7f) << 21) | ((original[7] & 0x7f) << 14) | ((original[8] & 0x7f) << 7) | (original[9] & 0x7f);
    audioStart = Math.min(original.length, 10 + tagSize);
  }
  if (audioEnd - audioStart >= 128 && original[audioEnd - 128] === 0x54 && original[audioEnd - 127] === 0x41 && original[audioEnd - 126] === 0x47) {
    audioEnd -= 128; // Remove stale ID3v1 values from the exported copy.
  }
  const frames = [createTextFrame('TIT2', metadata.title), createTextFrame('TPE1', metadata.artist), createTextFrame('TALB', metadata.album)];
  const frameSize = frames.reduce((total, frame) => total + frame.length, 0);
  const tag = new Uint8Array(10 + frameSize);
  tag.set([0x49, 0x44, 0x33, 0x04, 0x00, 0x00], 0); // ID3v2.4
  tag.set(encodeSynchsafe(frameSize), 6);
  let offset = 10;
  frames.forEach(frame => { tag.set(frame, offset); offset += frame.length; });
  const output = new Uint8Array(tag.length + audioEnd - audioStart);
  output.set(tag, 0);
  output.set(original.subarray(audioStart, audioEnd), tag.length);
  return new Blob([output.buffer as ArrayBuffer], { type: 'audio/mpeg' });
}

const BACKUP_VERSION = 1;
const BACKUP_STORAGE_KEYS = ['underground-eq', EQ_PRESETS_KEY, EQ_ACTIVE_PRESET_KEY, PLAYLISTS_KEY, 'underground-playback-settings', 'underground-playback-queue', PLAYBACK_POSITION_KEY];
type BackupWritable = { write: (data: string) => Promise<void>; close: () => Promise<void>; abort?: () => Promise<void> };
type BackupFileHandle = { createWritable: () => Promise<BackupWritable>; getFile: () => Promise<File> };
type BackupDirectoryHandle = { getFileHandle: (name: string, options: { create: boolean }) => Promise<BackupFileHandle>; removeEntry: (name: string) => Promise<void> };
type BackupWindow = Window & { showSaveFilePicker?: (options: { suggestedName: string; types: Array<{ description: string; accept: Record<string, string[]> }> }) => Promise<BackupFileHandle> };

async function writeBlobAsBase64(blob: Blob, writable: BackupWritable): Promise<void> {
  const reader = blob.stream().getReader();
  let carry = new Uint8Array(0);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const bytes = new Uint8Array(carry.length + value.length);
      bytes.set(carry);
      bytes.set(value, carry.length);
      const completeLength = bytes.length - (bytes.length % 3);
      // Encode and write bounded chunks. Awaiting each write applies backpressure
      // so neither the audio file nor its Base64 representation accumulates in RAM.
      for (let offset = 0; offset < completeLength; offset += 0x6000) {
        const end = Math.min(offset + 0x6000, completeLength);
        let binary = '';
        for (let index = offset; index < end; index += 1) binary += String.fromCharCode(bytes[index]);
        await writable.write(btoa(binary));
      }
      carry = bytes.slice(completeLength);
    }
    if (carry.length) {
      let binary = '';
      for (let index = 0; index < carry.length; index += 1) binary += String.fromCharCode(carry[index]);
      await writable.write(btoa(binary));
    }
  } finally {
    reader.releaseLock();
  }
}
function base64ToBlob(base64: string, type: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type });
}

function safeDownloadName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '-').replace(/[. ]+$/, '').trim() || 'underground-track';
}

export default function App() {
  const [tracks, setTracks] = useState<Track[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const ignorePauseUntilPlayRef = useRef(false);
  const savedPlaybackRef = useRef<SavedPlayback | null>(null);
  const [query, setQuery] = useState('');
  const [section, setSection] = useState<Section>('all');
  const [folderFilter, setFolderFilter] = useState('');
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(() => readPlaybackSettings().volume);
  const [message, setMessage] = useState('Importá música para crear tu biblioteca local');
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [showEQ, setShowEQ] = useState(false);
  const [showLyrics, setShowLyrics] = useState(false);
  const [showVisualizer, setShowVisualizer] = useState(false);
  const [showNowPlaying, setShowNowPlaying] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [queueIds, setQueueIds] = useState<string[]>([]);
  const [playbackContextIds, setPlaybackContextIds] = useState<string[] | null>(null);
  const [queueLoaded, setQueueLoaded] = useState(false);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [playlistsLoaded, setPlaylistsLoaded] = useState(false);
  const [showPlaylists, setShowPlaylists] = useState(false);
  const [showDuplicates, setShowDuplicates] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [scanningDuplicates, setScanningDuplicates] = useState(false);
  const [duplicateScanProgress, setDuplicateScanProgress] = useState({ done: 0, total: 0 });
  const [duplicateGroups, setDuplicateGroups] = useState<DuplicateGroup[]>([]);
  const [duplicateSelection, setDuplicateSelection] = useState<Set<string>>(() => new Set());
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [playlistName, setPlaylistName] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ title: '', artist: '', album: '', tags: '' });
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const coverRef = useRef<HTMLInputElement>(null);
  const backupFileRef = useRef<HTMLInputElement>(null);
  const [eq, setEq] = useState<number[]>(() => { try { const saved = localStorage.getItem('underground-eq'); const parsed = saved ? JSON.parse(saved) : null; return Array.isArray(parsed) && parsed.length === 5 && parsed.every((value: unknown) => typeof value === 'number' && Number.isFinite(value)) ? parsed.map((value: number) => Math.max(-12, Math.min(12, value))) : [0, 0, 0, 0, 0]; } catch { return [0, 0, 0, 0, 0]; } });
  const [customEqPresets, setCustomEqPresets] = useState<EqPreset[]>(readCustomEqPresets);
  const [activeEqPresetId, setActiveEqPresetId] = useState(() => { try { return localStorage.getItem(EQ_ACTIVE_PRESET_KEY) || 'flat'; } catch { return 'flat'; } });
  const [eqPresetName, setEqPresetName] = useState('');
  const [shuffle, setShuffle] = useState(() => readPlaybackSettings().shuffle);
  const [repeat, setRepeat] = useState(() => readPlaybackSettings().repeat);
  const audioRef = useRef<HTMLAudioElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const lrcRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const objectUrlRef = useRef<string | null>(null);
  const lastProgressUiUpdateRef = useRef(0);
  const lastPlaybackPersistRef = useRef(0);
  const latestPlaybackRef = useRef<SavedPlayback | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const filtersRef = useRef<BiquadFilterNode[]>([]);
  const sourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const current = tracks.find(track => track.id === activeId) || null;
  const folders = useMemo(() => Array.from(new Set(tracks.map(track => track.folder))).sort(), [tracks]);
  const allTags = useMemo(() => Array.from(new Map(tracks.flatMap(track => track.tags || []).map(tag => [tag.toLocaleLowerCase(), tag])).values()).sort((a, b) => a.localeCompare(b)), [tracks]);
  const [tagFilter, setTagFilter] = useState('');
  const visible = useMemo(() => tracks.filter(track => {
    const haystack = `${track.title} ${track.artist} ${track.album} ${track.folder} ${(track.tags || []).join(' ')}`.toLowerCase();
    const matches = haystack.includes(query.toLowerCase());
    return matches && (section === 'favorites' ? track.favorite : section === 'folders' ? (!folderFilter || track.folder === folderFilter) : section === 'tags' ? (!tagFilter || (track.tags || []).some(tag => tag.toLocaleLowerCase() === tagFilter.toLocaleLowerCase())) : true);
  }), [tracks, query, section, folderFilter, tagFilter]);
  const currentLyrics = useMemo(() => current?.lyrics ? parseLrc(current.lyrics) : [], [current?.lyrics]);
  const activeLyric = currentLyrics.filter(line => line.seconds <= progress).at(-1);

  useEffect(() => { getTracks().then(items => { setTracks(items); setMessage(`${items.length} pista(s) recuperadas del almacenamiento local`); try { const rawQueue = localStorage.getItem('underground-playback-queue'); const savedQueue = rawQueue ? JSON.parse(rawQueue) : null; setQueueIds(Array.isArray(savedQueue) ? savedQueue.filter((id: unknown): id is string => typeof id === 'string' && items.some(track => track.id === id)) : []); } catch { setQueueIds([]); } finally { setQueueLoaded(true); } try { const rawPlaylists = localStorage.getItem(PLAYLISTS_KEY); const savedPlaylists = rawPlaylists ? JSON.parse(rawPlaylists) : null; setPlaylists(Array.isArray(savedPlaylists) ? savedPlaylists.filter((item: unknown): item is Playlist => !!item && typeof item === 'object' && typeof (item as Playlist).id === 'string' && typeof (item as Playlist).name === 'string' && Array.isArray((item as Playlist).trackIds)).map((item: Playlist) => ({ ...item, trackIds: item.trackIds.filter(id => items.some(track => track.id === id)) })) : []); } catch { setPlaylists([]); } finally { setPlaylistsLoaded(true); } try { const raw = localStorage.getItem(PLAYBACK_POSITION_KEY); const saved = raw ? JSON.parse(raw) as Partial<SavedPlayback> : null; if (saved && typeof saved.trackId === 'string' && typeof saved.position === 'number' && Number.isFinite(saved.position) && saved.position >= 0 && items.some(track => track.id === saved.trackId)) { savedPlaybackRef.current = { trackId: saved.trackId, position: saved.position }; setActiveId(saved.trackId); } } catch { /* Ignorar estado de reproducción inválido */ } }).catch(() => setMessage('No se pudo acceder al almacenamiento local de este navegador.')); }, []);
  useEffect(() => {
    const persistLatestPlayback = () => {
      const saved = latestPlaybackRef.current;
      if (!saved) return;
      try {
        localStorage.setItem(PLAYBACK_POSITION_KEY, JSON.stringify(saved));
        lastPlaybackPersistRef.current = Date.now();
      } catch { /* Storage may be unavailable */ }
    };
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') persistLatestPlayback(); };
    window.addEventListener('pagehide', persistLatestPlayback);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', persistLatestPlayback);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);
  useEffect(() => { if (audioRef.current) audioRef.current.volume = volume; }, [volume]);
  useEffect(() => { try { localStorage.setItem('underground-playback-settings', JSON.stringify({ volume, shuffle, repeat })); } catch { /* Storage may be unavailable */ } }, [volume, shuffle, repeat]);
  useEffect(() => { if (!queueLoaded) return; try { localStorage.setItem('underground-playback-queue', JSON.stringify(queueIds)); } catch { /* Storage may be unavailable */ } }, [queueIds, queueLoaded]);
  useEffect(() => { if (!playlistsLoaded) return; try { localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(playlists)); } catch { setMessage('No se pudieron guardar las playlists en este dispositivo.'); } }, [playlists, playlistsLoaded]);
  useEffect(() => { if (!current?.cover) { setCoverUrl(null); return; } const url = URL.createObjectURL(current.cover); setCoverUrl(url); return () => URL.revokeObjectURL(url); }, [current?.id, current?.cover]);
  useEffect(() => {
    const standalone = window.matchMedia('(display-mode: standalone)').matches ||
      Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
    setIsInstalled(standalone);
    const onInstallPrompt = (event: Event) => { event.preventDefault(); setInstallPrompt(event as InstallPromptEvent); };
    const onInstalled = () => { setIsInstalled(true); setInstallPrompt(null); setMessage('UNDERGROUND quedó instalada en este dispositivo.'); };
    window.addEventListener('beforeinstallprompt', onInstallPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onInstallPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);
  const installApp = async () => {
    if (!installPrompt) {
      setMessage('Para instalar: abrí el menú ⋮ de Chrome y elegí “Instalar aplicación” o “Agregar a pantalla principal”.');
      return;
    }
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    setInstallPrompt(null);
    setMessage(choice.outcome === 'accepted' ? 'Instalación aceptada. Terminá el proceso desde Android.' : 'Instalación cancelada. Podés instalarla desde el menú de Chrome.');
  };
  useEffect(() => {
    if (!audioRef.current || !current) return;
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    const url = URL.createObjectURL(current.blob);
    objectUrlRef.current = url;
    audioRef.current.src = url;
    audioRef.current.load();
    setProgress(0); setDuration(0);
    if (savedPlaybackRef.current?.trackId === activeId) { const resumeAt = savedPlaybackRef.current.position; const restorePosition = () => { if (audioRef.current && Number.isFinite(audioRef.current.duration)) { audioRef.current.currentTime = Math.min(resumeAt, Math.max(0, audioRef.current.duration - 0.25)); setProgress(audioRef.current.currentTime); savedPlaybackRef.current = null; } }; audioRef.current.addEventListener('loadedmetadata', restorePosition, { once: true }); }
    return () => { if (objectUrlRef.current === url) { URL.revokeObjectURL(url); objectUrlRef.current = null; } };
  }, [activeId]);
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !activeId) return;
    if (playing) audio.play().catch(() => { setPlaying(false); setMessage('Tocá reproducir nuevamente para iniciar el audio.'); });
    else audio.pause();
  }, [playing, activeId]);
  useEffect(() => {
    try { localStorage.setItem('underground-eq', JSON.stringify(eq)); } catch { /* Storage may be unavailable */ }
    filtersRef.current.forEach((filter, index) => { filter.gain.value = eq[index] || 0; });
  }, [eq]);
  useEffect(() => { try { localStorage.setItem(EQ_PRESETS_KEY, JSON.stringify(customEqPresets)); } catch { setMessage('No se pudieron guardar los presets del ecualizador.'); } }, [customEqPresets]);
  useEffect(() => { try { localStorage.setItem(EQ_ACTIVE_PRESET_KEY, activeEqPresetId); } catch { /* Storage may be unavailable */ } }, [activeEqPresetId]);
  useEffect(() => {
    if (!showVisualizer) return;
    let frame = 0;
    const canvas = canvasRef.current;
    const analyser = analyserRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const count = 48;
    const values = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    let lastDraw = 0;
    const draw = (timestamp: number) => {
      frame = requestAnimationFrame(draw);
      if (timestamp - lastDraw < 33) return;
      lastDraw = timestamp;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
      const height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      ctx.clearRect(0, 0, width, height);
      if (analyser && values) analyser.getByteFrequencyData(values);
      const barWidth = width / count;
      for (let i = 0; i < count; i++) {
        const value = analyser && values ? values[i] / 255 : (Math.sin(Date.now() / 260 + i * .45) + 1) * .08;
        const barHeight = Math.max(3, value * height * .9);
        ctx.fillStyle = '#e3333b';
        ctx.fillRect(i * barWidth + 2, height - barHeight, Math.max(2, barWidth - 4), barHeight);
      }
    };
    draw(0);
    return () => cancelAnimationFrame(frame);
  }, [showVisualizer, playing]);
  useEffect(() => () => { if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current); audioContextRef.current?.close(); }, []);

  const setupAudioGraph = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!audioContextRef.current) {
      const AudioContextClass = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) return;
      const context = new AudioContextClass();
      const source = context.createMediaElementSource(audio);
      const frequencies = [60, 250, 1000, 4000, 12000];
      const filters = frequencies.map((frequency, index) => {
        const filter = context.createBiquadFilter();
        filter.type = index === 0 ? 'lowshelf' : index === frequencies.length - 1 ? 'highshelf' : 'peaking';
        filter.frequency.value = frequency; filter.Q.value = 1;
        return filter;
      });
      const analyser = context.createAnalyser(); analyser.fftSize = 256;
      source.connect(filters[0]);
      filters.forEach((filter, index) => { if (index < filters.length - 1) filter.connect(filters[index + 1]); });
      filters[filters.length - 1].connect(analyser); analyser.connect(context.destination);
      audioContextRef.current = context; sourceRef.current = source; filtersRef.current = filters; analyserRef.current = analyser;
      filters.forEach((filter, index) => { filter.gain.value = eq[index] || 0; });
    }
    if (audioContextRef.current.state === 'suspended') await audioContextRef.current.resume();
  }, [eq]);

  const importFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const incoming = Array.from(files).filter(file => audioTypes.test(file.name));
    const items: Track[] = incoming.map(file => {
      const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
      const parts = relative.split('/').filter(Boolean);
      const title = file.name.replace(/\.[^.]+$/, '');
      return { id: `${relative || file.name}-${file.size}-${file.lastModified}`, name: file.name, title, artist: 'Artista desconocido', album: 'Sin álbum', folder: parts.length > 1 ? parts.slice(0, -1).join('/') : 'Música importada', type: file.name.split('.').pop()?.toUpperCase() || 'AUDIO', blob: file, favorite: false, addedAt: Date.now() };
    });
    if (!items.length) { setMessage('No se encontraron archivos de audio compatibles.'); return; }

    // Reimporting an existing file must never reset its edited metadata or personal data.
    const existingIds = new Set(tracks.map(track => track.id));
    const seenIds = new Set<string>();
    const newItems = items.filter(track => {
      if (existingIds.has(track.id) || seenIds.has(track.id)) return false;
      seenIds.add(track.id);
      return true;
    });
    const alreadyPresent = items.length - newItems.length;
    if (!newItems.length) {
      setMessage(`${alreadyPresent} archivo(s) ya estaban en la biblioteca. No se modificó ningún dato.`);
      return;
    }

    await putTracks(newItems);
    setTracks(previous => {
      const map = new Map(previous.map(track => [track.id, track]));
      newItems.forEach(track => { if (!map.has(track.id)) map.set(track.id, track); });
      return Array.from(map.values()).sort((a, b) => a.title.localeCompare(b.title));
    });
    setMessage(`${newItems.length} archivo(s) nuevo(s) importado(s).${alreadyPresent ? ` ${alreadyPresent} ya estaban en la biblioteca y se conservaron sin cambios.` : ''}`);
    if (!activeId) setActiveId(newItems[0].id);
  };
  const importLyrics = async (files: FileList | null) => {
    if (!files?.length) return;
    const updates: Track[] = [];
    for (const file of Array.from(files).filter(file => file.name.toLowerCase().endsWith('.lrc'))) {
      const base = file.name.replace(/\.lrc$/i, '').toLowerCase();
      const match = tracks.find(track => track.name.replace(/\.[^.]+$/, '').toLowerCase() === base || track.title.toLowerCase() === base);
      if (match) updates.push({ ...match, lyrics: await file.text() });
    }
    if (updates.length) { await putTracks(updates); setTracks(previous => previous.map(track => updates.find(update => update.id === track.id) || track)); setMessage(`${updates.length} archivo(s) LRC asociado(s).`); }
    else setMessage('No se encontraron pistas con el mismo nombre para asociar las letras.');
  };
  const playTrack = async (id: string, contextIds: string[] | null = null) => { await setupAudioGraph(); if (id !== activeId) ignorePauseUntilPlayRef.current = true; setPlaybackContextIds(contextIds); setActiveId(id); setPlaying(true); };
  const queuedTracks = queueIds.map(id => tracks.find(track => track.id === id)).filter((track): track is Track => Boolean(track));
  const allEqPresets = [...BUILTIN_EQ_PRESETS, ...customEqPresets];
  const activeEqPreset = allEqPresets.find(preset => preset.id === activeEqPresetId) || BUILTIN_EQ_PRESETS[0];
  const eqPresetModified = activeEqPreset.values.some((value, index) => value !== eq[index]);
  const activeEqPresetIsCustom = customEqPresets.some(preset => preset.id === activeEqPresetId);
  const applyEqPreset = (id: string) => { const preset = allEqPresets.find(item => item.id === id); if (!preset) return; setActiveEqPresetId(id); setEq([...preset.values]); };
  const saveEqPreset = () => { const name = eqPresetName.trim(); if (!name) return; const preset: EqPreset = { id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, name, values: [...eq] }; setCustomEqPresets(previous => [...previous, preset]); setActiveEqPresetId(preset.id); setEqPresetName(''); setMessage(`Preset “${name}” guardado.`); };
  const updateEqPreset = () => { if (!activeEqPresetIsCustom) return; setCustomEqPresets(previous => previous.map(preset => preset.id === activeEqPresetId ? { ...preset, values: [...eq] } : preset)); setMessage(`Preset “${activeEqPreset.name}” actualizado.`); };
  const renameEqPreset = () => { if (!activeEqPresetIsCustom) return; const name = window.prompt('Nuevo nombre del preset', activeEqPreset.name)?.trim(); if (!name) return; setCustomEqPresets(previous => previous.map(preset => preset.id === activeEqPresetId ? { ...preset, name } : preset)); };
  const deleteEqPreset = () => { if (!activeEqPresetIsCustom || !window.confirm(`¿Eliminar el preset “${activeEqPreset.name}”?`)) return; setCustomEqPresets(previous => previous.filter(preset => preset.id !== activeEqPresetId)); applyEqPreset('flat'); setMessage('Preset personalizado eliminado.'); };
  const selectedPlaylist = playlists.find(item => item.id === selectedPlaylistId) || null;
  const playlistTracks = selectedPlaylist?.trackIds.map(id => tracks.find(track => track.id === id)).filter((track): track is Track => Boolean(track)) || [];
  const createPlaylist = () => { const name = playlistName.trim(); if (!name) return; const now = Date.now(); const item: Playlist = { id: `playlist-${now}-${Math.random().toString(36).slice(2, 8)}`, name, trackIds: [], createdAt: now, updatedAt: now }; setPlaylists(previous => [...previous, item]); setSelectedPlaylistId(item.id); setPlaylistName(''); setMessage(`Playlist “${name}” creada.`); };
  const renamePlaylist = (id: string) => { const name = window.prompt('Nuevo nombre de la playlist', playlists.find(item => item.id === id)?.name || '')?.trim(); if (!name) return; setPlaylists(previous => previous.map(item => item.id === id ? { ...item, name, updatedAt: Date.now() } : item)); };
  const deletePlaylist = (id: string) => { const item = playlists.find(entry => entry.id === id); if (!item || !window.confirm(`¿Eliminar la playlist “${item.name}”? Las canciones originales no se borrarán.`)) return; setPlaylists(previous => previous.filter(entry => entry.id !== id)); if (selectedPlaylistId === id) setSelectedPlaylistId(null); setMessage(`Playlist “${item.name}” eliminada. Los archivos siguen en tu biblioteca.`); };
  const addToPlaylist = (playlistId: string, trackId: string) => setPlaylists(previous => previous.map(item => item.id === playlistId ? { ...item, trackIds: item.trackIds.includes(trackId) ? item.trackIds : [...item.trackIds, trackId], updatedAt: Date.now() } : item));
  const removeFromPlaylist = (playlistId: string, trackId: string) => setPlaylists(previous => previous.map(item => item.id === playlistId ? { ...item, trackIds: item.trackIds.filter(id => id !== trackId), updatedAt: Date.now() } : item));
  const playPlaylist = async (item: Playlist) => { if (!item.trackIds.length) { setMessage('Esta playlist todavía no tiene canciones.'); return; } const ids = item.trackIds.filter(id => tracks.some(track => track.id === id)); if (!ids.length) return; await playTrack(ids[0], ids); setMessage(`Reproduciendo playlist: ${item.name}`); };
  const addToQueue = (id: string) => { setQueueIds(previous => previous.includes(id) ? previous : [...previous, id]); setMessage(queueIds.includes(id) ? 'La pista ya está en la cola.' : 'Pista agregada a la cola.'); };
  const removeFromQueue = (id: string) => setQueueIds(previous => previous.filter(item => item !== id));
  const moveInQueue = (index: number, direction: number) => setQueueIds(previous => { const target = index + direction; if (target < 0 || target >= previous.length) return previous; const next = [...previous]; [next[index], next[target]] = [next[target], next[index]]; return next; });
  const togglePlay = async () => {
    if (!current) { if (tracks[0]) await playTrack(tracks[0].id); return; }
    await setupAudioGraph(); setPlaying(value => !value);
  };
  const nextTrack = async (direction: number) => {
    // Playlist context takes priority; otherwise use the manual queue, then the library.
    // The library is a playback context only and is never copied into the manual queue.
    const sourceIds = playbackContextIds?.length
      ? playbackContextIds
      : queueIds.length
        ? queueIds
        : tracks.map(track => track.id);
    const source = sourceIds.map(id => tracks.find(track => track.id === id)).filter((track): track is Track => Boolean(track));
    if (!source.length) { setPlaying(false); audioRef.current?.pause(); return; }
    if (shuffle && direction > 0 && source.length > 1) {
      const candidates = source.filter(track => track.id !== activeId);
      if (candidates.length) { await playTrack(candidates[Math.floor(Math.random() * candidates.length)].id, playbackContextIds); return; }
    }
    const index = source.findIndex(track => track.id === activeId);
    const nextIndex = index < 0 ? (direction > 0 ? 0 : source.length - 1) : index + direction;
    if (nextIndex < 0 || nextIndex >= source.length) { setPlaying(false); audioRef.current?.pause(); return; }
    await playTrack(source[nextIndex].id, playbackContextIds);
  };
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    if (current) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: current.title,
        artist: current.artist || 'UNDERGROUND OFFLINE PLAYER',
        album: current.album || 'Biblioteca local',
        artwork: [{ src: coverUrl || `${import.meta.env.BASE_URL}icons/icon-192.png`, sizes: coverUrl ? '512x512' : '192x192', type: coverUrl ? (current.cover?.type || 'image/jpeg') : 'image/png' }]
      });
    } else navigator.mediaSession.metadata = null;
    const actions: Array<[MediaSessionAction, MediaSessionActionHandler | null]> = [
      ['play', () => { void togglePlay(); }],
      ['pause', () => setPlaying(false)],
      ['previoustrack', () => { void nextTrack(-1); }],
      ['nexttrack', () => { void nextTrack(1); }],
      ['seekto', (details) => { if (details.seekTime != null) seek(details.seekTime); }]
    ];
    actions.forEach(([action, handler]) => {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* Acción no soportada */ }
    });
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    return () => actions.forEach(([action]) => {
      try { navigator.mediaSession.setActionHandler(action, null); } catch { /* Acción no soportada */ }
    });
  }, [current?.id, current?.title, current?.artist, current?.album, current?.cover, coverUrl, playing, tracks, activeId]);
  useEffect(() => {
    if (!('mediaSession' in navigator) || !duration || !Number.isFinite(duration)) return;
    try { navigator.mediaSession.setPositionState({ duration, playbackRate: 1, position: Math.min(progress, duration) }); } catch { /* No disponible */ }
  }, [progress, duration]);
  const toggleFavorite = async (track: Track) => {
    const updated = { ...track, favorite: !track.favorite }; await putTrack(updated);
    setTracks(previous => previous.map(item => item.id === track.id ? updated : item));
  };
  const updateTime = (forcePersist = false) => {
    const audio = audioRef.current;
    if (!audio) return;
    const position = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const durationValue = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (activeId) latestPlaybackRef.current = { trackId: activeId, position };
    const now = Date.now();
    // Audio timeupdate can fire several times per second. Limit full React renders.
    if (now - lastProgressUiUpdateRef.current >= 250 || forcePersist) {
      lastProgressUiUpdateRef.current = now;
      setProgress(position);
      setDuration(durationValue);
    }
    // Persist at most every 10 seconds, and always on pause/end/page exit.
    if (activeId && (forcePersist || now - lastPlaybackPersistRef.current >= 10000)) {
      try {
        localStorage.setItem(PLAYBACK_POSITION_KEY, JSON.stringify({ trackId: activeId, position } satisfies SavedPlayback));
        lastPlaybackPersistRef.current = now;
      } catch { /* Storage may be unavailable */ }
    }
  };
  const seek = (value: number) => { if (audioRef.current) { audioRef.current.currentTime = value; setProgress(value); } };
  const startEdit = () => { if (!current) return; setDraft({ title: current.title, artist: current.artist, album: current.album, tags: (current.tags || []).join(', ') }); setEditing(true); };
  const saveEdit = async () => { if (!current) return; const updated = { ...current, title: draft.title, artist: draft.artist, album: draft.album, tags: parseTags(draft.tags) }; await putTrack(updated); setTracks(previous => previous.map(track => track.id === current.id ? updated : track)); setEditing(false); setMessage('Metadatos actualizados en la biblioteca local.'); };
  const exportMp3Copy = async () => {
    if (!current) return;
    if (!/\.mp3$/i.test(current.name)) { setMessage('La exportación de etiquetas ID3 está disponible únicamente para archivos MP3.'); return; }
    try {
      const updated = { ...current, title: draft.title, artist: draft.artist, album: draft.album, tags: parseTags(draft.tags) };
      await putTrack(updated);
      setTracks(previous => previous.map(track => track.id === current.id ? updated : track));
      const exported = await createMp3WithId3(current.blob, updated);
      const url = URL.createObjectURL(exported);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${safeDownloadName(current.name.replace(/\.mp3$/i, ''))} - UNDERGROUND.mp3`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      setEditing(false);
      setMessage('Copia MP3 exportada con etiquetas ID3. El archivo original permanece intacto.');
    } catch {
      setMessage('No se pudo exportar la copia MP3. El archivo original no fue modificado.');
    }
  };
  const onFiles = (event: ChangeEvent<HTMLInputElement>) => { void importFiles(event.target.files); event.target.value = ''; };

  const openBackupPicker = () => {
    const input = backupFileRef.current as (HTMLInputElement & { showPicker?: () => void }) | null;
    if (!input) { setMessage('No se pudo abrir el selector de respaldos.'); return; }
    try {
      if (typeof input.showPicker === 'function') input.showPicker();
      else input.click();
    } catch {
      try { input.click(); }
      catch { setMessage('El navegador bloqueó el selector. Abrí UNDERGROUND desde Chrome y volvé a intentar.'); }
    }
  };

  const exportBackup = async () => {
    if (backupBusy) return;
    const filename = `underground-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const picker = (window as BackupWindow).showSaveFilePicker;
    // Open the native save dialog synchronously from the button gesture,
    // before doing any asynchronous backup work.
    const saveHandlePromise = picker
      ? picker.call(window, { suggestedName: filename, types: [{ description: 'Respaldo UNDERGROUND', accept: { 'application/json': ['.json'] } }] })
      : null;
    setBackupBusy(true);
    setMessage(`Preparando respaldo de ${tracks.length} pista(s)…`);
    let writable: BackupWritable | null = null;
    let temporaryDirectory: BackupDirectoryHandle | null = null;
    try {
      let fileHandle: BackupFileHandle;
      if (saveHandlePromise) {
        fileHandle = await saveHandlePromise;
      } else {
        // Fallback for browsers without the native save picker: stream to OPFS,
        // then hand the completed disk-backed File to the browser download manager.
        const storage = navigator.storage as StorageManager & { getDirectory?: () => Promise<BackupDirectoryHandle> };
        if (!storage.getDirectory) throw new Error('Este navegador no permite guardar respaldos grandes. Abrí UNDERGROUND desde Chrome actualizado.');
        temporaryDirectory = await storage.getDirectory();
        fileHandle = await temporaryDirectory.getFileHandle(filename, { create: true });
      }
      writable = await fileHandle.createWritable();
      const write = (value: string) => writable!.write(value);
      await write('{"format":"UNDERGROUND-PLAYER-BACKUP","version":');
      await write(String(BACKUP_VERSION));
      await write(',"createdAt":');
      await write(JSON.stringify(new Date().toISOString()));
      await write(',"tracks":[');

      for (let index = 0; index < tracks.length; index += 1) {
        const { blob, cover, ...metadata } = tracks[index];
        if (index > 0) await write(',');
        await write(JSON.stringify(metadata).slice(0, -1));
        await write(',"blob":{"type":');
        await write(JSON.stringify(blob.type));
        await write(',"base64":"');
        await writeBlobAsBase64(blob, writable);
        await write('"');
        await write('}');
        if (cover) {
          await write(',"cover":{"type":');
          await write(JSON.stringify(cover.type));
          await write(',"base64":"');
          await writeBlobAsBase64(cover, writable);
          await write('"}');
        }
        await write('}');
        setMessage(`Respaldando pistas: ${index + 1}/${tracks.length}…`);
      }

      const localStorageState = Object.fromEntries(BACKUP_STORAGE_KEYS.map(key => [key, localStorage.getItem(key)]));
      await write('],"localStorage":');
      await write(JSON.stringify(localStorageState));
      await write('}');
      await writable.close();
      writable = null;

      if (temporaryDirectory) {
        const file = await fileHandle.getFile();
        const url = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => {
          URL.revokeObjectURL(url);
          void temporaryDirectory?.removeEntry(filename).catch(() => undefined);
        }, 120000);
      }
      setMessage(`Respaldo completado: ${tracks.length} pista(s). ${temporaryDirectory ? 'Revisá Descargas.' : 'El archivo quedó guardado en la ubicación elegida.'}`);
    } catch (error) {
      await writable?.abort?.().catch(() => undefined);
      if (error instanceof DOMException && error.name === 'AbortError') {
        setMessage('Respaldo cancelado. No se modificó la biblioteca.');
      } else {
        setMessage(error instanceof Error ? `No se pudo generar el respaldo: ${error.message}` : 'No se pudo generar el respaldo.');
      }
    } finally {
      setBackupBusy(false);
    }
  };
  const importBackup = async (file: File | undefined) => {
    if (!file || backupBusy) return;
    setBackupBusy(true);
    setMessage('Leyendo archivo de respaldo…');
    try {
      const payload = JSON.parse(await file.text()) as { format?: string; version?: number; tracks?: unknown[]; localStorage?: Record<string, unknown> };
      if (payload.format !== 'UNDERGROUND-PLAYER-BACKUP' || payload.version !== BACKUP_VERSION || !Array.isArray(payload.tracks) || !payload.localStorage || typeof payload.localStorage !== 'object') {
        throw new Error('Formato de respaldo no compatible.');
      }
      const restoredTracks: Track[] = payload.tracks.map((item: any) => {
        if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.title !== 'string' || typeof item.artist !== 'string' || typeof item.album !== 'string' || typeof item.folder !== 'string' || typeof item.type !== 'string' || typeof item.favorite !== 'boolean' || typeof item.addedAt !== 'number' || !item.blob || typeof item.blob.base64 !== 'string') {
          throw new Error('El respaldo contiene una pista inválida.');
        }
        return { ...item, tags: Array.isArray(item.tags) ? item.tags.filter((tag: unknown): tag is string => typeof tag === 'string').map((tag: string) => tag.trim()).filter(Boolean) : [], blob: base64ToBlob(item.blob.base64, typeof item.blob.type === 'string' ? item.blob.type : ''), ...(item.cover && typeof item.cover.base64 === 'string' ? { cover: base64ToBlob(item.cover.base64, typeof item.cover.type === 'string' ? item.cover.type : 'image/jpeg') } : { cover: undefined }) } as Track;
      });
      const allowedKeys = new Set(BACKUP_STORAGE_KEYS);
      const savedState = Object.entries(payload.localStorage).filter(([key, value]) => allowedKeys.has(key) && (typeof value === 'string' || value === null));
      if (!window.confirm(`¿Restaurar este respaldo? Se reemplazará la biblioteca actual por ${restoredTracks.length} pista(s) y se restaurarán playlists, cola y ajustes. Esta acción no se puede deshacer.`)) return;
      await replaceAllTracks(restoredTracks);
      BACKUP_STORAGE_KEYS.forEach(key => localStorage.removeItem(key));
      savedState.forEach(([key, value]) => { if (typeof value === 'string') localStorage.setItem(key, value); });
      setMessage('Respaldo restaurado. Actualizando UNDERGROUND…');
      window.location.reload();
    } catch (error) {
      setMessage(error instanceof Error ? `No se pudo restaurar: ${error.message}` : 'No se pudo restaurar el respaldo. La biblioteca no fue reemplazada.');
    } finally {
      setBackupBusy(false);
    }
  };

  const scanLibraryDuplicates = async () => {
    if (!tracks.length) { setDuplicateGroups([]); setMessage('La biblioteca está vacía.'); return; }
    if (!globalThis.crypto?.subtle) { setMessage('El navegador no permite analizar archivos de forma segura en este contexto. Abrí la PWA mediante HTTPS.'); return; }
    setScanningDuplicates(true);
    setDuplicateGroups([]);
    setDuplicateSelection(new Set());
    setDuplicateScanProgress({ done: 0, total: tracks.length });
    try {
      const byHash = new Map<string, Track[]>();
      for (let index = 0; index < tracks.length; index++) {
        const track = tracks[index];
        const bytes = await track.blob.arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
        const group = byHash.get(hash) || [];
        group.push(track);
        byHash.set(hash, group);
        setDuplicateScanProgress({ done: index + 1, total: tracks.length });
      }
      const groups = Array.from(byHash.entries())
        .filter(([, items]) => items.length > 1)
        .map(([hash, items]) => ({ hash, tracks: [...items].sort((a, b) => a.addedAt - b.addedAt) }));
      const defaults = new Set(groups.flatMap(group => group.tracks.slice(1).map(track => track.id)));
      setDuplicateGroups(groups);
      setDuplicateSelection(defaults);
      setMessage(groups.length ? `Análisis terminado: ${groups.length} grupo(s) de archivos idénticos.` : 'Análisis terminado: no se encontraron archivos idénticos.');
    } catch {
      setMessage('No se pudo completar el análisis de duplicados. No se eliminó ningún archivo.');
    } finally {
      setScanningDuplicates(false);
    }
  };
  const toggleDuplicateSelection = (id: string, checked: boolean) => {
    setDuplicateSelection(previous => {
      const next = new Set(previous);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  };
  const removeSelectedDuplicates = async () => {
    const ids = Array.from(duplicateSelection);
    if (!ids.length) return;
    if (!window.confirm(`¿Eliminar ${ids.length} archivo(s) duplicado(s) de la biblioteca? Se conservarán las copias no seleccionadas. Esta acción no se puede deshacer.`)) return;
    try {
      await deleteTracks(ids);
      const removed = new Set(ids);
      setTracks(previous => previous.filter(track => !removed.has(track.id)));
      setQueueIds(previous => previous.filter(id => !removed.has(id)));
      setPlaylists(previous => previous.map(item => ({ ...item, trackIds: item.trackIds.filter(id => !removed.has(id)), updatedAt: Date.now() })));
      if (savedPlaybackRef.current && removed.has(savedPlaybackRef.current.trackId)) savedPlaybackRef.current = null;
      if (activeId && removed.has(activeId)) {
        const replacement = tracks.find(track => !removed.has(track.id));
        setPlaying(false);
        setActiveId(replacement?.id || null);
      }
      try {
        const saved = localStorage.getItem(PLAYBACK_POSITION_KEY);
        const position = saved ? JSON.parse(saved) as Partial<SavedPlayback> : null;
        if (position?.trackId && removed.has(position.trackId)) localStorage.removeItem(PLAYBACK_POSITION_KEY);
      } catch { /* Ignorar estado de reproducción inválido */ }
      setDuplicateGroups(previous => previous.map(group => ({ ...group, tracks: group.tracks.filter(track => !removed.has(track.id)) })).filter(group => group.tracks.length > 1));
      setDuplicateSelection(new Set());
      setMessage(`${ids.length} copia(s) duplicada(s) eliminada(s) de la biblioteca. Los archivos originales del dispositivo no se modificaron.`);
    } catch {
      setMessage('No se pudieron eliminar las copias seleccionadas. La biblioteca no se actualizó.');
    }
  };

  const setTrackCover = async (files: FileList | null) => { if (!current || !files?.[0]) return; const file = files[0]; if (!file.type.startsWith('image/')) { setMessage('Seleccioná un archivo de imagen válido.'); return; } const updated = { ...current, cover: file }; await putTrack(updated); setTracks(previous => previous.map(track => track.id === current.id ? updated : track)); setMessage('Carátula guardada localmente para esta pista.'); };

  return <div className="shell">
    <aside className="rail">
      <div className="brand-mark">U<span>.</span></div>
      <button className={section === 'all' ? 'rail-btn selected' : 'rail-btn'} title="Biblioteca" onClick={() => { setSection('all'); setFolderFilter(''); }}><Disc3 /></button>
      <button className={section === 'favorites' ? 'rail-btn selected' : 'rail-btn'} title="Favoritos" onClick={() => setSection('favorites')}><Heart /></button>
      <button className={section === 'folders' ? 'rail-btn selected' : 'rail-btn'} title="Carpetas" onClick={() => { setSection('folders'); setFolderFilter(''); }}><Folder /></button>
      <button className={section === 'tags' ? 'rail-btn selected' : 'rail-btn'} title="Etiquetas" onClick={() => { setSection('tags'); setTagFilter(''); }}><Tags /></button>
      <button className={showPlaylists ? 'rail-btn selected' : 'rail-btn'} title="Playlists" onClick={() => { setShowPlaylists(value => !value); setShowQueue(false); }}><Library /></button>
      <div className="rail-bottom"><AudioLines /></div>
    </aside>
    <main className="main">
      <header className="topbar">
        <div><div className="eyebrow">PERSONAL AUDIO SYSTEM / 001</div><h1>UNDERGROUND<span>.</span></h1></div>
        <div className="top-actions"><span className="offline"><i/> OFFLINE MODE</span>{!isInstalled && <button className="install-btn" onClick={() => void installApp()}><Plus size={15}/><span>{installPrompt ? 'INSTALAR APP' : 'CÓMO INSTALAR'}</span></button>}<button className="icon-btn" disabled={backupBusy} onClick={() => void exportBackup()} title="Exportar biblioteca y ajustes"><HardDriveDownload size={15}/><span>RESPALDAR</span></button><button className="icon-btn" disabled={backupBusy} onClick={openBackupPicker} title="Restaurar desde un respaldo"><HardDriveUpload size={15}/><span>RESTAURAR</span></button><button className="icon-btn" onClick={() => fileRef.current?.click()}><Plus size={17}/><span>IMPORTAR</span></button></div>
      </header>
      <section className="hero">
        <div className="hero-copy"><div className="eyebrow red">YOUR MUSIC. YOUR RULES.</div><h2>NO SIGNAL.<br/><em>NO LIMITS.</em></h2><p>Tu biblioteca. Tu dispositivo. Sin streaming. Sin cuentas. Sin anuncios.</p></div>
        <div className="hero-art"><div className="art-ring"/><div className="art-word">U/G</div><div className="art-stamp">LOCAL<br/>SOUND<br/>SYSTEM</div></div>
        <div className="hero-index">EST. 2026<br/>BUILT FOR THE UNDERGROUND</div>
      </section>
      <section className="library-head">
        <div><div className="eyebrow">COLLECTION / {String(tracks.length).padStart(3, '0')} TRACKS</div><h3>{section === 'favorites' ? 'FAVORITOS' : section === 'folders' ? 'CARPETAS' : section === 'tags' ? 'ETIQUETAS' : 'TU BIBLIOTECA'}<span>.</span></h3></div>
        <div className="library-tools"><button className="outline-btn duplicate-scan-trigger" onClick={() => { setShowDuplicates(true); setShowQueue(false); setShowPlaylists(false); }}><ScanSearch size={15}/> DUPLICADOS</button><div className="search"><Search size={16}/><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Buscar en tu música"/></div><button className="outline-btn" onClick={() => folderRef.current?.click()}><Folder size={15}/> IMPORTAR CARPETA</button></div>
      </section>
      {section === 'folders' && <div className="folder-strip"><button className={!folderFilter ? 'folder-chip chosen' : 'folder-chip'} onClick={() => setFolderFilter('')}>TODAS LAS CARPETAS</button>{folders.map(folder => <button key={folder} className={folderFilter === folder ? 'folder-chip chosen' : 'folder-chip'} onClick={() => setFolderFilter(folder)}>{folder}</button>)}</div>}
      {section === 'tags' && <div className="folder-strip"><button className={!tagFilter ? 'folder-chip chosen' : 'folder-chip'} onClick={() => setTagFilter('')}>TODAS LAS ETIQUETAS</button>{allTags.map(tag => <button key={tag.toLocaleLowerCase()} className={tagFilter.toLocaleLowerCase() === tag.toLocaleLowerCase() ? 'folder-chip chosen' : 'folder-chip'} onClick={() => setTagFilter(tag)}>{tag}</button>)}{allTags.length === 0 && <span className="muted">Todavía no hay etiquetas. Asignalas desde Editar metadatos.</span>}</div>}
      <div className="table-head"><span># / TRACK</span><span>ÁLBUM</span><span>CARPETA</span><span>FORMATO</span><span></span></div>
      <section className="track-list">
        {visible.length === 0 ? <div className="empty"><Music2 size={34}/><strong>NO HAY PISTAS TODAVÍA</strong><span>{query ? 'Probá con otra búsqueda.' : 'Importá archivos MP3, FLAC, WAV, M4A u OGG.'}</span><button className="red-btn" onClick={() => fileRef.current?.click()}>SELECCIONAR MÚSICA</button></div> : visible.map(track => <div className={activeId === track.id ? 'track active' : 'track'} key={track.id}>
          <button className="track-play" onClick={() => void playTrack(track.id)}>{activeId === track.id && playing ? <AudioLines size={16}/> : <Play size={15}/>}</button>
          <div className="track-name" onClick={() => void playTrack(track.id)}><strong>{track.title}</strong><small>{track.artist}</small>{track.tags?.length ? <small className="track-tags">{track.tags.join(' · ')}</small> : null}</div>
          <div className="track-album">{track.album}</div><div className="track-folder">{track.folder}</div><div className="track-type">{track.type}</div>
          <button className="queue-add" title={queueIds.includes(track.id) ? 'Ya está en la cola' : 'Agregar a la cola'} onClick={() => addToQueue(track.id)} disabled={queueIds.includes(track.id)}><Plus size={15}/></button><button className={track.favorite ? 'fav on' : 'fav'} title="Favorito" onClick={() => void toggleFavorite(track)}><Heart size={16} fill={track.favorite ? 'currentColor' : 'none'}/></button>
        </div>)}
      </section>
      <div className="status-line"><span>{message}</span><span>LOCAL LIBRARY / PRIVATE BY DESIGN</span></div>
    </main>
    <footer className="player">
      <div className="now-playing"><button className="cover cover-select" title="Asignar carátula" disabled={!current} onClick={() => coverRef.current?.click()}>{coverUrl ? <img src={coverUrl} alt="Carátula"/> : <Disc3 size={25}/>}</button><button className="np-details" title="Abrir reproductor" disabled={!current} onClick={() => setShowNowPlaying(true)}><strong>{current?.title || 'NOTHING PLAYING'}</strong><small>{current?.artist || 'Seleccioná una pista'}</small></button><button className="mini-action" title="Editar metadatos" disabled={!current} onClick={startEdit}><Pencil size={15}/></button></div>
      <div className="transport"><div className="controls"><button title="Aleatorio" className={shuffle ? 'control-on' : ''} onClick={() => setShuffle(value => !value)}><Shuffle/></button><button onClick={() => void nextTrack(-1)}><SkipBack/></button><button className="play-main" onClick={() => void togglePlay()}>{playing ? <Pause fill="currentColor"/> : <Play fill="currentColor"/>}</button><button onClick={() => void nextTrack(1)}><SkipForward/></button><button title="Repetir pista" className={repeat ? 'control-on' : ''} onClick={() => setRepeat(value => !value)}><Repeat/></button></div><div className="timeline"><span>{fmt(progress)}</span><input aria-label="Progreso" type="range" min="0" max={duration || 100} value={Math.min(progress, duration || 100)} onChange={event => seek(Number(event.target.value))}/><span>{fmt(duration)}</span></div></div>
      <div className="player-right"><button title="Playlists" className={showPlaylists ? 'control-on' : ''} onClick={() => { setShowPlaylists(value => !value); setShowQueue(false); }}><Library size={16}/></button><button title="Cola de reproducción" className={showQueue ? 'control-on' : ''} onClick={() => { setShowQueue(value => !value); setShowPlaylists(false); }}><ListMusic size={16}/></button><button title="Letras LRC" className={showLyrics ? 'control-on' : ''} onClick={() => setShowLyrics(value => !value)}><FileText size={16}/></button><button title="Ecualizador" className={showEQ ? 'control-on' : ''} onClick={() => setShowEQ(value => !value)}><SlidersHorizontal size={16}/></button><button title="Visualizador" className={showVisualizer ? 'control-on' : ''} onClick={() => setShowVisualizer(value => !value)}><Activity size={16}/></button><Volume2 size={17}/><input aria-label="Volumen" type="range" min="0" max="1" step="0.01" value={volume} onChange={event => setVolume(Number(event.target.value))}/></div>
    </footer>
    {showNowPlaying && current && <div className="now-playing-backdrop" onClick={() => setShowNowPlaying(false)}><section className="now-playing-screen" onClick={event => event.stopPropagation()}><header className="np-header"><button onClick={() => setShowNowPlaying(false)} title="Cerrar"><X/></button><span>NOW PLAYING / LOCAL</span><button title="Editar metadatos" onClick={startEdit}><Pencil/></button></header><div className="np-artwork">{coverUrl ? <img src={coverUrl} alt="Carátula"/> : <Disc3/>}</div><div className="np-track-info"><small>REPRODUCIENDO DESDE TU BIBLIOTECA</small><h2>{current.title}</h2><p>{current.artist}</p><span>{current.album}</span></div><div className="np-timeline"><span>{fmt(progress)}</span><input aria-label="Progreso de reproducción" type="range" min="0" max={duration || 100} value={Math.min(progress,duration || 100)} onChange={event => seek(Number(event.target.value))}/><span>{fmt(duration)}</span></div><div className="np-controls"><button title="Aleatorio" className={shuffle ? 'control-on' : ''} onClick={() => setShuffle(v => !v)}><Shuffle/></button><button title="Anterior" onClick={() => void nextTrack(-1)}><SkipBack/></button><button className="np-play" onClick={() => void togglePlay()}>{playing ? <Pause fill="currentColor"/> : <Play fill="currentColor"/>}</button><button title="Siguiente" onClick={() => void nextTrack(1)}><SkipForward/></button><button title="Repetir" className={repeat ? 'control-on' : ''} onClick={() => setRepeat(v => !v)}><Repeat/></button></div><div className="np-tools"><button className={showQueue ? 'control-on' : ''} onClick={() => setShowQueue(v => !v)}><ListMusic/> COLA</button><button className={showLyrics ? 'control-on' : ''} onClick={() => setShowLyrics(v => !v)}><FileText/> LETRAS</button><button className={showEQ ? 'control-on' : ''} onClick={() => setShowEQ(v => !v)}><SlidersHorizontal/> EQ</button><button className={showVisualizer ? 'control-on' : ''} onClick={() => setShowVisualizer(v => !v)}><Activity/> VISUALIZER</button></div><div className="np-volume"><Volume2/><input aria-label="Volumen" type="range" min="0" max="1" step="0.01" value={volume} onChange={event => setVolume(Number(event.target.value))}/></div></section></div>}
    {showPlaylists && <section className="floating-panel playlists-panel"><div className="panel-head"><strong>PLAYLISTS / {playlists.length}</strong><button onClick={() => setShowPlaylists(false)} title="Cerrar playlists"><X size={16}/></button></div><form className="playlist-create" onSubmit={event => { event.preventDefault(); createPlaylist(); }}><input aria-label="Nombre de la playlist" placeholder="Nombre de la nueva playlist" value={playlistName} onChange={event => setPlaylistName(event.target.value)} maxLength={48}/><button type="submit" disabled={!playlistName.trim()} title="Crear playlist"><Plus size={16}/></button></form><div className="playlist-layout"><div className="playlist-list">{playlists.length ? playlists.map(item => <button key={item.id} className={selectedPlaylistId === item.id ? 'playlist-card selected' : 'playlist-card'} onClick={() => setSelectedPlaylistId(item.id)}><span className="playlist-icon"><ListMusic size={17}/></span><span className="playlist-card-copy"><strong>{item.name}</strong><small>{item.trackIds.length} canciones</small></span></button>) : <div className="playlist-empty">Todavía no creaste playlists.</div>}</div>{selectedPlaylist && <div className="playlist-detail"><div className="playlist-detail-head"><div><strong>{selectedPlaylist.name}</strong><small>{playlistTracks.length} pistas</small></div><div className="playlist-detail-actions"><button title="Renombrar playlist" onClick={() => renamePlaylist(selectedPlaylist.id)}><Pencil size={14}/></button><button title="Eliminar playlist" onClick={() => deletePlaylist(selectedPlaylist.id)}><Trash2 size={14}/></button></div></div><div className="playlist-play-actions"><button className="red-btn" onClick={() => void playPlaylist(selectedPlaylist)} disabled={!playlistTracks.length}><Play size={14}/> REPRODUCIR LISTA</button></div><div className="playlist-song-list">{playlistTracks.length ? playlistTracks.map((track,index) => <div className="playlist-song" key={track.id}><button className="playlist-song-play" onClick={() => { const ids = selectedPlaylist.trackIds.filter(id => tracks.some(t => t.id === id)); void playTrack(track.id, ids); }}><span>{String(index+1).padStart(2,'0')}</span><strong>{track.title}</strong><small>{track.artist}</small></button><button title="Quitar de esta playlist" onClick={() => removeFromPlaylist(selectedPlaylist.id,track.id)}><X size={14}/></button></div>) : <div className="playlist-empty">Agregá canciones desde tu biblioteca.</div>}</div><div className="playlist-add-head">AGREGAR DESDE BIBLIOTECA</div><div className="playlist-add-list">{tracks.filter(track => !selectedPlaylist.trackIds.includes(track.id)).map(track => <button key={track.id} onClick={() => addToPlaylist(selectedPlaylist.id,track.id)}><Plus size={13}/><span><strong>{track.title}</strong><small>{track.artist}</small></span></button>)}</div></div>}</div><div className="queue-footer"><span>Playlists guardadas solo en este dispositivo.</span><span>Archivos originales intactos.</span></div></section>}
    {showDuplicates && <section className="floating-panel duplicate-panel"><div className="panel-head"><strong>ANÁLISIS DE BIBLIOTECA / DUPLICADOS</strong><button onClick={() => setShowDuplicates(false)} title="Cerrar análisis"><X size={16}/></button></div><p className="duplicate-intro">Se comparan huellas SHA-256 del contenido completo de cada archivo. Detecta copias idénticas aunque tengan otro nombre o estén en otra carpeta.</p><button className="red-btn duplicate-run" onClick={() => void scanLibraryDuplicates()} disabled={scanningDuplicates || !tracks.length}><ScanSearch size={14}/>{scanningDuplicates ? ' ANALIZANDO...' : ' ESCANEAR BIBLIOTECA'}</button>{scanningDuplicates && <div className="duplicate-progress"><div><span>ARCHIVOS ANALIZADOS</span><strong>{duplicateScanProgress.done} / {duplicateScanProgress.total}</strong></div><progress value={duplicateScanProgress.done} max={duplicateScanProgress.total || 1}/></div>}{!scanningDuplicates && duplicateGroups.length > 0 && <><div className="duplicate-summary"><strong>{duplicateGroups.length} GRUPOS</strong><span>{duplicateGroups.reduce((sum, group) => sum + group.tracks.length - 1, 0)} COPIAS SOBRANTES</span></div><div className="duplicate-groups">{duplicateGroups.map((group, index) => <div className="duplicate-group" key={group.hash}><div className="duplicate-group-head"><strong>GRUPO {String(index + 1).padStart(2, '0')}</strong><span>{group.tracks.length} ARCHIVOS IDÉNTICOS</span></div>{group.tracks.map((track, trackIndex) => <label className="duplicate-track" key={track.id}><input type="checkbox" checked={duplicateSelection.has(track.id)} onChange={event => toggleDuplicateSelection(track.id, event.target.checked)}/><span className="duplicate-track-copy"><strong>{track.title}</strong><small>{track.name} · {track.folder}</small></span><span className={duplicateSelection.has(track.id) ? 'duplicate-action selected' : 'duplicate-action'}>{duplicateSelection.has(track.id) ? 'ELIMINAR' : trackIndex === 0 ? 'CONSERVAR · MÁS ANTIGUO' : 'CONSERVAR'}</span></label>)}</div>)}</div><div className="duplicate-footer"><span>{duplicateSelection.size} copia(s) seleccionada(s) para eliminar</span><button className="red-btn" onClick={() => void removeSelectedDuplicates()} disabled={!duplicateSelection.size}><Trash2 size={14}/> DEPURAR SELECCIÓN</button></div></>}{!scanningDuplicates && duplicateGroups.length === 0 && duplicateScanProgress.total > 0 && <div className="duplicate-empty">NO SE ENCONTRARON DUPLICADOS EXACTOS</div>}<div className="duplicate-note">La opción ELIMINAR quita la pista de la biblioteca interna de UNDERGROUND. No borra archivos de la memoria del teléfono ni de sus carpetas originales. Las letras, carátulas y metadatos de la copia eliminada también dejan de estar disponibles.</div></section>}
    {showQueue && <section className="floating-panel queue-panel"><div className="panel-head"><strong>COLA DE REPRODUCCIÓN / {queuedTracks.length}</strong><button onClick={() => setShowQueue(false)} title="Cerrar cola"><X size={16}/></button></div><div className="queue-list">{queuedTracks.length ? queuedTracks.map((track, index) => <div className={track.id === activeId ? 'queue-item queue-current' : 'queue-item'} key={track.id}><button className="queue-track" onClick={() => void playTrack(track.id)}><span>{String(index + 1).padStart(2, '0')}</span><strong>{track.title}</strong><small>{track.artist}</small></button><div className="queue-actions"><button title="Subir" disabled={index === 0} onClick={() => moveInQueue(index, -1)}><ArrowUp size={14}/></button><button title="Bajar" disabled={index === queuedTracks.length - 1} onClick={() => moveInQueue(index, 1)}><ArrowDown size={14}/></button><button title="Quitar de la cola" onClick={() => removeFromQueue(track.id)}><Trash2 size={14}/></button></div></div>) : <div className="empty queue-empty"><ListMusic size={28}/><strong>COLA VACÍA</strong><span>Agregá pistas desde tu biblioteca.</span></div>}</div><div className="queue-footer"><span>La cola se guarda en este dispositivo.</span><button className="reset-btn" onClick={() => setQueueIds([])} disabled={!queueIds.length}>VACIAR COLA</button></div></section>}
    {showEQ && <section className="floating-panel eq-panel"><div className="panel-head"><strong>ECUALIZADOR / 5 BANDAS</strong><button onClick={() => setShowEQ(false)}><X size={16}/></button></div><div className="eq-preset-select"><label htmlFor="eq-preset">PRESET ACTIVO</label><select id="eq-preset" value={activeEqPresetId} onChange={event => applyEqPreset(event.target.value)}><optgroup label="PREDEFINIDOS">{BUILTIN_EQ_PRESETS.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}</optgroup>{customEqPresets.length > 0 && <optgroup label="PERSONALIZADOS">{customEqPresets.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}</optgroup>}</select></div><div className="eq-sliders">{['60 Hz', '250 Hz', '1 kHz', '4 kHz', '12 kHz'].map((label, index) => <label key={label}><input aria-label={label} type="range" min="-12" max="12" step="1" value={eq[index]} onChange={event => setEq(previous => previous.map((value, i) => i === index ? Number(event.target.value) : value))}/><b>{eq[index] > 0 ? '+' : ''}{eq[index]} dB</b><span>{label}</span></label>)}</div><div className="eq-preset-actions">{eqPresetModified && activeEqPresetIsCustom && <button className="reset-btn" onClick={updateEqPreset}>ACTUALIZAR PRESET</button>}{activeEqPresetIsCustom && <><button className="reset-btn" onClick={renameEqPreset}>RENOMBRAR</button><button className="reset-btn" onClick={deleteEqPreset}>ELIMINAR</button></>}{eqPresetModified && !activeEqPresetIsCustom && <form className="eq-preset-save" onSubmit={event => { event.preventDefault(); saveEqPreset(); }}><input aria-label="Nombre del preset" placeholder="Nombre del preset" value={eqPresetName} onChange={event => setEqPresetName(event.target.value)} maxLength={32}/><button type="submit" disabled={!eqPresetName.trim()}>GUARDAR COMO</button></form>}<button className="reset-btn" onClick={() => applyEqPreset('flat')}>RESTABLECER</button></div></section>}
    {showLyrics && <section className="floating-panel lyrics-panel"><div className="panel-head"><strong>LETRAS / LRC</strong><button onClick={() => setShowLyrics(false)}><X size={16}/></button></div><div className="lyrics-body">{currentLyrics.length ? <>{currentLyrics.map((line, index) => <p key={`${line.seconds}-${index}`} className={activeLyric === line ? 'lyric-active' : ''}>{line.text}</p>)}<button className="reset-btn" onClick={() => lrcRef.current?.click()}>CAMBIAR ARCHIVO LRC</button></> : <><p className="muted">No hay letras sincronizadas para esta pista.</p><button className="reset-btn" onClick={() => lrcRef.current?.click()}>IMPORTAR ARCHIVO .LRC</button></>}</div></section>}
    {showVisualizer && <section className="floating-panel visualizer-panel"><div className="panel-head"><strong>VISUALIZER / AUDIO SPECTRUM</strong><button onClick={() => setShowVisualizer(false)}><X size={16}/></button></div><canvas ref={canvasRef}/></section>}
    {editing && <div className="modal-backdrop"><section className="edit-modal"><div className="panel-head"><strong>EDITAR METADATOS</strong><button onClick={() => setEditing(false)}><X size={16}/></button></div><label>TÍTULO<input value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })}/></label><label>ARTISTA<input value={draft.artist} onChange={event => setDraft({ ...draft, artist: event.target.value })}/></label><label>ÁLBUM<input value={draft.album} onChange={event => setDraft({ ...draft, album: event.target.value })}/></label><label>ETIQUETAS<input value={draft.tags} onChange={event => setDraft({ ...draft, tags: event.target.value })} placeholder="Ej.: hip hop, instrumental, entrenamiento"/><small className="muted">Separá las etiquetas con comas. Se guardan solo en esta biblioteca.</small></label><p className="muted">Guardar cambios actualiza la biblioteca local. Exportar crea una copia MP3 con etiquetas ID3; nunca sobrescribe el archivo original.</p><div className="edit-actions"><button className="outline-btn" disabled={!current?.name.toLowerCase().endsWith('.mp3')} onClick={() => void exportMp3Copy()}>EXPORTAR COPIA MP3</button><button className="red-btn" onClick={() => void saveEdit()}>GUARDAR EN BIBLIOTECA</button></div>{current && !current.name.toLowerCase().endsWith('.mp3') && <p className="muted">La exportación ID3 solo está disponible para archivos MP3.</p>}</section></div>}
    <audio ref={audioRef} preload="metadata" playsInline onTimeUpdate={() => updateTime()} onLoadedMetadata={() => updateTime(true)} onEnded={() => { updateTime(true); if (repeat && audioRef.current) { audioRef.current.currentTime = 0; void audioRef.current.play(); } else void nextTrack(1); }} onPlay={() => { ignorePauseUntilPlayRef.current = false; setPlaying(true); }} onPause={() => { updateTime(true); if (ignorePauseUntilPlayRef.current) return; setPlaying(false); }} />
    <input ref={backupFileRef} className="backup-file-input" type="file" accept="application/json,.json" onChange={event => { void importBackup(event.target.files?.[0]); event.target.value = ''; }}/>
    <input ref={coverRef} hidden type="file" accept="image/*" onChange={event => { void setTrackCover(event.target.files); event.target.value = ""; }}/>
    <input ref={fileRef} hidden type="file" accept="audio/*,.flac,.opus" multiple onChange={onFiles}/>
    <input ref={folderRef} hidden type="file" accept="audio/*,.flac,.opus" multiple {...({ webkitdirectory: '', directory: '' } as object)} onChange={onFiles}/>
    <input ref={lrcRef} hidden type="file" accept=".lrc,text/plain" multiple onChange={event => { void importLyrics(event.target.files); event.target.value = ''; }}/>
  </div>;
}
