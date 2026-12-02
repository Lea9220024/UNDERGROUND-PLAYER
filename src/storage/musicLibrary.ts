import type { Track } from '../types/track';

const DB = 'underground-player-db';
const STORE = 'tracks';

type InstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };
const PLAYBACK_POSITION_KEY = 'underground-last-playback';
const audioTypes = /\.(mp3|m4a|aac|wav|flac|ogg|opus|webm)$/i;
const fmt = (n: number) => `${Math.floor((n || 0) / 60)}:${String(Math.floor((n || 0) % 60)).padStart(2, '0')}`;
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

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: 'id' }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function getTracks(): Promise<Track[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).getAll();
    request.onsuccess = () => resolve((request.result as Track[]).sort((a, b) => a.title.localeCompare(b.title)));
    request.onerror = () => reject(request.error);
  });
}
async function putTracks(items: Track[]) {
  const db = await openDB();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    items.forEach(item => tx.objectStore(STORE).put(item));
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
  });
}
async function putTrack(item: Track) { await putTracks([item]); }
