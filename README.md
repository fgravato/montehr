# Only Runs ⚾

MLB Home Run tracker — last 7/14/30/60 days with exit velocity, launch angle, distance, bat speed, barrel, pitch type, pitcher/batter/ballpark.

## Setup

```bash
npm install
export BALLDONTLIE_API=your_key_here   # or BDL_API_KEY
node server.js
# open http://localhost:3000
```

## Data

- **First load**: 1-2 min (fetches games → stats → plate appearances → players, all cached)
- **Cached loads**: <100ms
- Cache stored in `.cache.json`, TTL 1 hour
- Clear cache: `GET /api/clear-cache`

## Features

- Filter by team, search by player/venue
- Sort by EV, distance, launch angle, bat speed
- Barrel indicator 🔥
- Pitch type + speed for each HR
- Top/bottom inning marker
