import { Router } from 'express';
import fs from 'fs';
import path from 'path';

/**
 * Public reference data shared by the website and the app: Nigeria's states → LGAs → wards (with coordinates).
 * GET /locations/nigeria            all states
 * GET /locations/nigeria?state=Lagos one state (smaller payload for pickers)
 */
const r = Router();

type Ward = { name: string; latitude: number; longitude: number };
type State = { state: string; lgas: { name: string; wards: Ward[] }[] };

let cached: State[] | null = null;
function load(): State[] {
  // data/ sits at the package root: ../../data from both src/routes (tsx) and dist/routes (built).
  if (!cached) cached = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'data', 'nigeria-locations.json'), 'utf8')) as State[];
  return cached;
}

r.get('/nigeria', (req, res) => {
  const all = load();
  const want = typeof req.query.state === 'string' ? req.query.state.trim().toLowerCase() : '';
  const data = want ? all.filter((s) => s.state.toLowerCase() === want) : all;
  // Read-only public data: any site may read it, and browsers/CDNs may keep it for a day.
  res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800' });
  res.json({ success: true, data });
});

export default r;
