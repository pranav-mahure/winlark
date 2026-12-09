import { readReplica } from './sync-merge.js';

const scope = 'https://www.googleapis.com/auth/drive.appdata';
const api = 'https://www.googleapis.com/drive/v3';
const upload = 'https://www.googleapis.com/upload/drive/v3/files';
const filename = 'winlark-sync.json';
let library;

export function loadGoogleIdentity() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (!library) library = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(fail, 20000);
    function fail() {
      clearTimeout(timer);
      library = null;
      script.remove();
      reject(new Error('Google sign-in could not load. Check your connection and try again.'));
    }
    script.src = 'https://accounts.google.com/gsi/client';
    script.onload = () => { clearTimeout(timer); resolve(); };
    script.onerror = fail;
    document.head.append(script);
  });
  return library;
}

export function authorize(clientId, hint) {
  const oauth = window.google.accounts.oauth2;
  return new Promise((resolve, reject) => {
    const client = oauth.initTokenClient({
      client_id: clientId, scope, include_granted_scopes: false,
      ...(hint ? { login_hint: hint } : {}),
      callback(response) {
        if (!response.access_token || !oauth.hasGrantedAllScopes(response, scope)) {
          reject(new Error('Drive access was not granted. You can reconnect any time.'));
        } else {
          resolve({ token: response.access_token, expires: Date.now() + Number(response.expires_in) * 1000 });
        }
      },
      error_callback: () => reject(new Error('Google sign-in closed or the popup was blocked. Try connecting again.')),
    });
    client.requestAccessToken({ prompt: hint ? '' : 'select_account' });
  });
}

export class GoogleDrive {
  constructor(token) {
    this.token = token;
    this.cache = new Map();
  }

  async request(url, options = {}) {
    const res = await fetch(url, {
      ...options, cache: 'no-store', signal: AbortSignal.timeout(60000),
      headers: { Authorization: 'Bearer ' + this.token, ...options.headers },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const error = new Error(body.error?.message || 'Drive request failed (HTTP ' + res.status + ').');
      error.status = res.status;
      error.retryable = res.status === 429 || res.status >= 500
        || body.error?.errors?.some(e => ['rateLimitExceeded', 'userRateLimitExceeded'].includes(e.reason));
      throw error;
    }
    return res;
  }

  async account() {
    const { user } = await (await this.request(api + '/about?fields=user(permissionId,emailAddress)')).json();
    if (!user?.permissionId) throw new Error('Google Drive could not identify this account.');
    return user;
  }

  async replicas() {
    const files = [];
    const params = new URLSearchParams({ spaces: 'appDataFolder', q: "trashed = false and name = '" + filename + "'",
      fields: 'nextPageToken,files(id,version)', pageSize: '100' });
    do {
      const page = await (await this.request(api + '/files?' + params)).json();
      if (!Array.isArray(page.files)) throw new Error('Drive returned an incomplete file list.');
      files.push(...page.files);
      if (!page.nextPageToken) break;
      params.set('pageToken', page.nextPageToken);
    } while (true);
    const replicas = [];
    for (const { id, version } of files) {
      let cached = this.cache.get(id);
      if (!cached || cached.version !== version) {
        const file = await (await this.request(api + '/files/' + encodeURIComponent(id) + '?alt=media')).json();
        cached = { version, replica: readReplica(file), raw: file };
        this.cache.set(id, cached);
      }
      replicas.push({ id, ...cached });
    }
    return replicas;
  }

  async write(file, id) {
    const replica = readReplica(file);
    const endpoint = upload + (id ? '/' + encodeURIComponent(id) : '') + '?uploadType=resumable&fields=id,version';
    const start = await this.request(endpoint, {
      method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': 'application/json' },
      body: JSON.stringify(id ? {} : { name: filename, parents: ['appDataFolder'], mimeType: 'application/json' }),
    });
    const location = start.headers.get('Location');
    if (!location || new URL(location).origin !== 'https://www.googleapis.com') {
      throw new Error('Drive returned an invalid upload address.');
    }
    const saved = await (await this.request(location, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(file),
    })).json();
    this.cache.set(saved.id, { version: saved.version, replica, raw: file });
  }
}
