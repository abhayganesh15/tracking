BMTC Route 378 ROAD-FOLLOWING demo + ETA

HOW TO UPDATE THE EXISTING NETLIFY SITE
1. Extract this ZIP; you should have index.html, conductor.html, passenger.html, route378.js, readme.txt together.
2. Open your existing Netlify project -> Deploys -> Deploy manually; drag the extracted folder.
3. Open conductor.html on the Netlify HTTPS link, choose Route 378, go to Track, press Simulate.
4. The app loads a road geometry from the OSRM public test server and stores it in this device's browser cache. A live network connection is required on first use.
5. Open passenger.html on another phone and wait until it loads the same road geometry. The route line, bus marker and approximate next-stop ETA will appear.
6. On the conductor app you can issue tickets. At the next stop, the bus waits briefly then deducts passengers getting off and shares crowd data through Supabase.
7. For a clean demo from Kengeri, use Reset trip in the conductor app before pressing Simulate.

WHAT THE ETA MEANS
- Demo time: accelerated wall-clock time until the bus arrives in the presentation.
- Normal time: approximate road distance remaining divided by 32 km/h; not a live-traffic forecast.
- Different simulation speeds (4x, 10x, 22x) are inferred from changes in the bus position by the passenger app after multiple updates; it starts with a 10x assumption.

IMPORTANT LIMITATIONS
- OSRM is a PUBLIC DEMO router subject to rate limits and outages. Not for commercial use or production apps; use your own routing backend or a paid mapping service in production.
- The bus follows OSRM drivable-road geometry via 16 approximate/selected stop locations. This is not a verified official bus route. Some stop coordinates are locality centres rather than exact bus stop poles.
- Both apps rely on your existing Supabase bus_live table and policies. No additional columns are needed beyond tickets_issued (already used in your earlier version).
- Open apps at HTTPS links. Keep the conductor page foregrounded so browsers keep running the simulation.
- Supabase public access and/or write policies must be secured before a public real-world rollout.
