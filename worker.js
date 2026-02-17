/**
 * MaxPlayer API Proxy - Cloudflare Worker v2
 * 
 * 环境变量 (Worker Settings → Variables):
 *   SPOTIFY_CLIENT_ID
 *   SPOTIFY_CLIENT_SECRET
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

let cachedToken = null;
let tokenExpiry = 0;

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/spotify/search') {
        return await handleSpotifySearch(url, env);
      }
      if (path === '/lyrics') {
        return await handleLyrics(url);
      }
      if (path === '/health') {
        const hasId = !!env.SPOTIFY_CLIENT_ID;
        const hasSecret = !!env.SPOTIFY_CLIENT_SECRET;
        return jsonResponse({
          status: 'ok',
          time: new Date().toISOString(),
          spotify_configured: hasId && hasSecret,
          env_check: {
            SPOTIFY_CLIENT_ID: hasId ? 'set (' + env.SPOTIFY_CLIENT_ID.slice(0,6) + '...)' : 'MISSING',
            SPOTIFY_CLIENT_SECRET: hasSecret ? 'set (hidden)' : 'MISSING',
          },
        });
      }
      return jsonResponse({
        error: 'Not found',
        routes: ['/health', '/spotify/search?q=xxx', '/lyrics?title=xxx&artist=xxx&duration=xxx'],
      }, 404);
    } catch (e) {
      return jsonResponse({ error: e.message, stack: e.stack?.split('\n').slice(0, 5) }, 500);
    }
  }
};

// ========== Spotify ==========

async function getSpotifyToken(env) {
  const now = Date.now();
  if (cachedToken && now < tokenExpiry) return cachedToken;

  const clientId = env.SPOTIFY_CLIENT_ID;
  const clientSecret = env.SPOTIFY_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error(
      'Spotify 环境变量未设置! 请在 Worker Settings → Variables 中添加 SPOTIFY_CLIENT_ID 和 SPOTIFY_CLIENT_SECRET'
    );
  }

  // Use btoa for base64 encoding
  const credentials = btoa(clientId + ':' + clientSecret);

  const resp = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + credentials,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error('Spotify token failed (' + resp.status + '): ' + text.slice(0, 300));
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error('Spotify token JSON parse failed: ' + text.slice(0, 200));
  }

  if (!data.access_token) {
    throw new Error('Spotify token missing access_token: ' + JSON.stringify(data));
  }

  cachedToken = data.access_token;
  tokenExpiry = now + (data.expires_in - 120) * 1000;
  return cachedToken;
}

async function handleSpotifySearch(url, env) {
  const q = url.searchParams.get('q');
  if (!q) return jsonResponse({ error: 'Missing ?q= parameter', results: [] }, 400);

  let token;
  try {
    token = await getSpotifyToken(env);
  } catch (e) {
    return jsonResponse({ error: e.message, results: [] }, 500);
  }

  async function doSearch(tok) {
    const searchUrl = 'https://api.spotify.com/v1/search?q=' + encodeURIComponent(q) + '&type=track&limit=3';
    const resp = await fetch(searchUrl, {
      headers: { 'Authorization': 'Bearer ' + tok },
    });
    return resp;
  }

  let resp = await doSearch(token);

  // Token expired -> retry once
  if (resp.status === 401) {
    cachedToken = null;
    tokenExpiry = 0;
    try {
      token = await getSpotifyToken(env);
    } catch (e) {
      return jsonResponse({ error: 'Spotify token retry failed: ' + e.message, results: [] }, 500);
    }
    resp = await doSearch(token);
  }

  if (!resp.ok) {
    const errText = await resp.text();
    return jsonResponse({
      error: 'Spotify search failed (' + resp.status + ')',
      detail: errText.slice(0, 500),
      query: q,
      results: [],
    }, 502);
  }

  let data;
  try {
    data = await resp.json();
  } catch (e) {
    return jsonResponse({ error: 'Spotify JSON parse failed', results: [] }, 502);
  }

  const results = (data.tracks?.items || []).map(function(item) {
    return {
      name: item.name,
      artist: (item.artists && item.artists[0]) ? item.artists[0].name : '',
      album: item.album ? item.album.name : '',
      cover_large: item.album?.images?.[0]?.url || null,
      cover_medium: item.album?.images?.[1]?.url || null,
      cover_small: item.album?.images?.[2]?.url || null,
      duration_ms: item.duration_ms,
    };
  });

  return jsonResponse({ results: results, query: q });
}

// ========== LRCLIB ==========

async function handleLyrics(url) {
  const title = url.searchParams.get('title');
  const artist = url.searchParams.get('artist') || '';
  const duration = url.searchParams.get('duration') || '';

  if (!title) return jsonResponse({ error: 'Missing ?title= parameter' }, 400);

  // Strategy 1: exact match
  var lyrics = await tryLrclib(title, artist, duration);

  // Strategy 2: search
  if (!lyrics) {
    lyrics = await tryLrclibSearch(title, artist);
  }

  // Strategy 3: cleaned title
  if (!lyrics) {
    var cleanTitle = cleanTrackTitle(title);
    if (cleanTitle !== title && cleanTitle.length > 0) {
      lyrics = await tryLrclib(cleanTitle, artist, duration);
      if (!lyrics) lyrics = await tryLrclibSearch(cleanTitle, artist);
    }
  }

  // Strategy 4: swap title and artist (some files have reversed naming)
  if (!lyrics && artist) {
    lyrics = await tryLrclib(artist, title, duration);
    if (!lyrics) lyrics = await tryLrclibSearch(artist, title);
  }

  if (lyrics) {
    return jsonResponse(lyrics);
  }

  return jsonResponse({ syncedLyrics: null, plainLyrics: null, searched: { title: title, artist: artist } });
}

function cleanTrackTitle(title) {
  return title
    .replace(/\s*[\(\[（【《].*?[\)\]）】》]\s*/g, '')
    .replace(/\s*[-–—]\s*(feat|ft|remix|ver|version|edit|mix|live|acoustic|instrumental|remaster|remastered)\.?\s*.*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function tryLrclib(title, artist, duration) {
  try {
    var params = new URLSearchParams();
    params.set('track_name', title);
    if (artist && artist !== '未知艺术家' && artist !== 'Unknown Artist') {
      params.set('artist_name', artist);
    }
    if (duration && parseFloat(duration) > 0) {
      params.set('duration', String(Math.round(parseFloat(duration))));
    }

    var resp = await fetch('https://lrclib.net/api/get?' + params.toString(), {
      headers: { 'User-Agent': 'MaxPlayer/1.0' },
    });
    if (!resp.ok) return null;

    var data = await resp.json();
    if (data.syncedLyrics || data.plainLyrics) {
      return {
        syncedLyrics: data.syncedLyrics || null,
        plainLyrics: data.plainLyrics || null,
        source: 'lrclib-get',
        matchedTrack: data.trackName,
        matchedArtist: data.artistName,
      };
    }
  } catch (e) { /* ignore */ }
  return null;
}

async function tryLrclibSearch(title, artist) {
  try {
    var q = title;
    if (artist && artist !== '未知艺术家' && artist !== 'Unknown Artist') {
      q = artist + ' ' + title;
    }

    var resp = await fetch('https://lrclib.net/api/search?q=' + encodeURIComponent(q), {
      headers: { 'User-Agent': 'MaxPlayer/1.0' },
    });
    if (!resp.ok) return null;

    var results = await resp.json();
    if (Array.isArray(results) && results.length > 0) {
      var best = results[0];
      if (best.syncedLyrics || best.plainLyrics) {
        return {
          syncedLyrics: best.syncedLyrics || null,
          plainLyrics: best.plainLyrics || null,
          source: 'lrclib-search',
          matchedTrack: best.trackName,
          matchedArtist: best.artistName,
        };
      }
    }
  } catch (e) { /* ignore */ }
  return null;
}

// ========== Helpers ==========

function jsonResponse(data, status) {
  if (typeof status === 'undefined') status = 200;
  return new Response(JSON.stringify(data, null, 2), {
    status: status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    },
  });
}
