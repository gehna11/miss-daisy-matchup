// Loads each team's EPA for an event from Statbotics (statbotics.io).
// EPA = "Expected Points Added": Statbotics' estimate of how many points a robot adds to its alliance per match.
// In our test on the real 2026 FMA District Championship it predicted playoff winners better than OPR
// (11 of 15 vs 8 of 15), and it has numbers BEFORE an event starts, so it's the app's main stat when available.
//
// No key is needed. The official Statbotics site was down in late 2026, so by default this uses a community
// copy of it (set in js/settings.js as statboticsUrl). To go back to the official one, set
//   statboticsUrl: 'https://api.statbotics.io/v3'
(function () {
  'use strict';
  const DEFAULT_URL = 'https://api-statbotics.iterativerefinement.com/v3';
  const round2 = v => (typeof v === 'number' && Number.isFinite(v)) ? Math.round(v * 100) / 100 : null;

  // Returns { frcN: { epa, auto, teleop, endgame, preseason } } for every team at the event.
  // preseason = true when the team hasn't played yet this season, so its EPA is mostly last season's.
  async function eventEpa(eventKey, baseUrl) {
    const base = String(baseUrl || DEFAULT_URL).trim().replace(/\/+$/, '');
    let r;
    try {
      r = await fetch(base + '/team_events?event=' + encodeURIComponent(eventKey) + '&limit=1000');
    } catch (e) {
      throw new Error('Could not reach Statbotics.');
    }
    if (!r.ok) throw new Error('Statbotics returned an error (' + r.status + ').');
    const list = await r.json();
    const out = {};
    (Array.isArray(list) ? list : []).forEach(te => {
      const e = te.epa || {}, b = e.breakdown || {};
      const epa = round2(e.total_points);
      if (epa === null) return;
      const preseason = !!te.first_event && te.status === 'Upcoming';
      // Before a team's first match of a new game, Statbotics just splits the total into 3 equal parts,
      // so the auto / teleop / endgame split means nothing yet: leave it out.
      out['frc' + te.team] = {
        epa,
        auto: preseason ? null : round2(b.auto_points),
        teleop: preseason ? null : round2(b.teleop_points),
        endgame: preseason ? null : round2(b.endgame_points),
        preseason,
      };
    });
    if (!Object.keys(out).length) throw new Error('Statbotics has no EPA for this event yet.');
    return out;
  }

  window.STATBOTICS = { eventEpa, DEFAULT_URL };
})();
