/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import { LeaderboardEntry, LiveSession, LiveActivityFeedItem } from './src/types';

// Store scores in a simple JSON file so they persist through container refreshes safely.
const DATA_FILE = path.join(process.cwd(), 'scores-db.json');

// Memory store fallback and caches
let leaderboardStore: LeaderboardEntry[] = [];
let liveSessions = new Map<string, LiveSession>();
let activityFeed: LiveActivityFeedItem[] = [];
const sseClients = new Set<express.Response>();

// Prepopulate database with realistic high scores
const DEFAULT_SCORES: LeaderboardEntry[] = [
  { id: 'd1', name: 'Jin-Woo', cps: 14.1, clicks: 71, duration: 5, timestamp: new Date(Date.now() - 3600000 * 2).toISOString(), country: 'KR', avatar: '🐉' },
  { id: 'd2', name: 'Alex_Clicker', cps: 12.8, clicks: 64, duration: 5, timestamp: new Date(Date.now() - 3600000 * 3).toISOString(), country: 'US', avatar: '⚡' },
  { id: 'd3', name: 'Yuki_S', cps: 11.6, clicks: 58, duration: 5, timestamp: new Date(Date.now() - 3600000 * 4).toISOString(), country: 'JP', avatar: '🦊' },
  { id: 'd4', name: 'HyperFinger', cps: 10.4, clicks: 52, duration: 5, timestamp: new Date(Date.now() - 3600000 * 8).toISOString(), country: 'CA', avatar: '🚀' },
  { id: 'd5', name: 'PianoHands', cps: 9.8, clicks: 49, duration: 5, timestamp: new Date(Date.now() - 3600000 * 12).toISOString(), country: 'DE', avatar: '🎹' },
  { id: 'd6', name: 'Jin-Woo', cps: 15.0, clicks: 15, duration: 1, timestamp: new Date(Date.now() - 3600000 * 1).toISOString(), country: 'KR', avatar: '🐉' },
  { id: 'd7', name: 'Alex_Clicker', cps: 13.0, clicks: 13, duration: 1, timestamp: new Date(Date.now() - 3600000 * 2).toISOString(), country: 'US', avatar: '⚡' },
  { id: 'd8', name: 'QuickFinger', cps: 10.2, clicks: 102, duration: 10, timestamp: new Date(Date.now() - 3600000 * 15).toISOString(), country: 'GB', avatar: '🦅' },
  { id: 'd9', name: 'Runner30', cps: 8.9, clicks: 267, duration: 30, timestamp: new Date(Date.now() - 3600000 * 20).toISOString(), country: 'AU', avatar: '🦘' }
];

const DEFAULT_FEED: LiveActivityFeedItem[] = [
  { id: 'f1', type: 'join', name: 'Jin-Woo', detail: 'joined the global tapping room', timestamp: Date.now() - 300000, avatar: '🐉' },
  { id: 'f2', type: 'score', name: 'Alex_Clicker', detail: 'set a high score of 12.8 CPS (5s)', timestamp: Date.now() - 150000, avatar: '⚡' }
];

// Initialize database
function loadDatabase() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      leaderboardStore = JSON.parse(raw);
    } else {
      leaderboardStore = [...DEFAULT_SCORES];
      saveDatabase();
    }
  } catch (err) {
    console.error('Error loading database, using default scores:', err);
    leaderboardStore = [...DEFAULT_SCORES];
  }

  // Prepopulate feed
  activityFeed = [...DEFAULT_FEED];
}

function saveDatabase() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(leaderboardStore, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error saving database to disk:', err);
  }
}

// Global broadcast to live clients
function broadcastEvent(type: string, data: any) {
  const payload = JSON.stringify({ type, data });
  // Send to all SSE subscribers
  sseClients.forEach(client => {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch (err) {
      console.error('Error writing to client, removing:', err);
      sseClients.delete(client);
    }
  });
}

// Clean stale clicking sessions
setInterval(() => {
  const now = Date.now();
  let changed = false;

  for (const [id, session] of liveSessions.entries()) {
    // If no tick for over 5 seconds, remove player from active sessions
    if (now - session.lastActive > 5000) {
      liveSessions.delete(id);
      changed = true;

      // Add a fade/depart notification in feed
      const departFeedItem: LiveActivityFeedItem = {
        id: `depart-${Math.random().toString(36).substring(2, 9)}`,
        type: 'active',
        name: session.name,
        detail: 'has finished clicking practice',
        timestamp: now,
        avatar: session.avatar
      };
      activityFeed.unshift(departFeedItem);
      if (activityFeed.length > 50) activityFeed.pop();
    }
  }

  if (changed) {
    broadcastEvent('presence', Array.from(liveSessions.values()));
    broadcastEvent('feed', activityFeed.slice(0, 20));
  }
}, 3000);

async function startServer() {
  loadDatabase();
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // API Endpoints:

  // SSE client endpoint for pushing live scores and updates
  app.get('/api/live', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    // Add client
    sseClients.add(res);

    // Immediately push initial data dump
    const initPayload = {
      type: 'init',
      data: {
        leaderboard: leaderboardStore,
        activeSessions: Array.from(liveSessions.values()),
        feed: activityFeed.slice(0, 25)
      }
    };
    res.write(`data: ${JSON.stringify(initPayload)}\n\n`);

    // Clean up when client disconnects
    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  // Get current raw leaderboard
  app.get('/api/leaderboard', (req, res) => {
    const duration = req.query.duration ? parseInt(req.query.duration as string) : 5;
    const scores = leaderboardStore
      .filter(s => s.duration === duration)
      .sort((a, b) => b.cps - a.cps)
      .slice(0, 50); // Top 50

    res.json(scores);
  });

  // Submit high score
  app.post('/api/score', (req, res) => {
    const { name, cps, clicks, duration, country, avatar } = req.body;

    if (!name || typeof cps !== 'number' || typeof clicks !== 'number' || !duration) {
      res.status(400).json({ error: 'Invalid parameters' });
      return;
    }

    const trimmedName = String(name).trim().substring(0, 16) || 'Anonymouse';
    const cleanAvatar = String(avatar || '🐭').substring(0, 4);
    const cleanCountry = String(country || 'UN').toUpperCase().substring(0, 2);

    const newScore: LeaderboardEntry = {
      id: `score-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
      name: trimmedName,
      cps: parseFloat(Number(cps).toFixed(2)),
      clicks: Math.floor(Number(clicks)),
      duration: Math.floor(Number(duration)),
      timestamp: new Date().toISOString(),
      country: cleanCountry,
      avatar: cleanAvatar
    };

    leaderboardStore.push(newScore);
    // Sort and store
    leaderboardStore.sort((a, b) => b.cps - a.cps);
    saveDatabase();

    // Add score submission to feed activity
    const feedItem: LiveActivityFeedItem = {
      id: `feed-${Date.now()}`,
      type: 'score',
      name: trimmedName,
      detail: `scored a magnificent ${cps.toFixed(1)} CPS in a ${duration}s test!`,
      timestamp: Date.now(),
      avatar: cleanAvatar
    };
    activityFeed.unshift(feedItem);
    if (activityFeed.length > 50) activityFeed.pop();

    // Broadcast updates
    broadcastEvent('score_added', newScore);
    broadcastEvent('leaderboard_update', leaderboardStore);
    broadcastEvent('feed', activityFeed.slice(0, 20));

    res.json({ success: true, score: newScore });
  });

  // Keep-alive/Tick payload for actively clicking users
  app.post('/api/live-tick', (req, res) => {
    const { id, name, tempCps, clicks, elapsedTime, duration, avatar } = req.body;

    if (!id || !name) {
      res.status(400).json({ error: 'Missing session ID or name' });
      return;
    }

    const trimmedName = String(name).trim().substring(0, 16) || 'Explorer';
    const cleanAvatar = String(avatar || '⚡').substring(0, 4);

    const isNew = !liveSessions.has(id);

    const session: LiveSession = {
      id,
      name: trimmedName,
      tempCps: parseFloat(Number(tempCps).toFixed(1)),
      clicks: Math.floor(Number(clicks)),
      elapsedTime: parseFloat(Number(elapsedTime).toFixed(1)),
      duration: Math.floor(Number(duration)),
      lastActive: Date.now(),
      avatar: cleanAvatar
    };

    liveSessions.set(id, session);

    // Send a feed entry for newly joined clicker
    if (isNew) {
      const feedItem: LiveActivityFeedItem = {
        id: `feed-join-${Date.now()}`,
        type: 'join',
        name: trimmedName,
        detail: 'stepped up to the tapping line',
        timestamp: Date.now(),
        avatar: cleanAvatar
      };
      activityFeed.unshift(feedItem);
      if (activityFeed.length > 50) activityFeed.pop();
      broadcastEvent('feed', activityFeed.slice(0, 20));
    }

    // Broadcast current presence mapping
    broadcastEvent('presence', Array.from(liveSessions.values()));

    res.json({ success: true });
  });

  // Vite Integration:
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    // Serve index.html for all routes in Express v4 SPA
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server starting up on http://0.0.0.0:${PORT}`);
  });
}

startServer();
