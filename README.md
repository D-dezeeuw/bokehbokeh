# BokehBokeh 📷✨

**The right camera settings for your light, instantly.**

A fully client-side web app that calculates shutter speed, aperture and ISO
from your location, the time of day and the weather — with interactive
sliders and one-tap presets for maximum or minimum bokeh.

## How it works

1. **Location** — asks the browser for your position (or search any city
   manually, e.g. `Amsterdam, NL`).
2. **Light model** — computes the sun's elevation for the selected time and
   maps it to a scene exposure value (EV at ISO 100): sunny-16 at midday,
   through golden hour, blue hour and twilight down to night.
3. **Weather** — fetches cloud cover and conditions from
   [Open-Meteo](https://open-meteo.com) (48 h, no API key) and subtracts the
   light the clouds steal. A manual override row works offline too.
4. **Exposure** — you pick the look with the aperture/ISO sliders or the
   **Max bokeh** (f/1.8) / **Deep focus** (f/11) presets; the app solves the
   shutter speed and warns about handheld blur, ND-filter territory and
   high-ISO noise. While a preset is active, ISO re-solves automatically as
   you scrub through the day.
5. **Light check** — an analog light-meter dial (candle → blazing sun)
   whose needle follows the active scene EV: the sun/weather model, your
   photo, or the **live viewfinder** — point the camera and it meters in
   real time (on Android the sensor's true exposure settings are read;
   elsewhere it estimates from the look), with one tap freezing the
   reading into the solver. Or snap/pick a photo (analyzed entirely on-device,
   never uploaded). EXIF tells which exposure the camera applied; the
   pixels tell how bright the frame actually rendered — combining both
   gives the true scene EV (a dark-rendered dim room reads darker than
   its settings imply, a blown beach reads brighter). Pixel markers
   (brightness, contrast, warmth, saturation, clipping, histogram)
   classify the scene — bright sun, overcast, shade, indoors, dim — and
   stand alone when there's no EXIF. The metered EV drives the main
   settings until cleared.
6. **Eclipse** — searches five years of new moons for solar eclipses
   visible from *your* spot, using a Meeus/ELP sun and moon corrected for
   the observer's own position on the spinning Earth (the moon sits a
   degree off its geocentric direction — twice the sun's width, so
   there's no eclipse without it). It reports magnitude and obscuration,
   first/last contact, where in the sky to look and how high, the cloud
   forecast for that hour, and a gear list that changes with the
   circumstances. A scrubber (or a play button) runs the moon across the
   disc while the panel dims with the light, and the settings follow:
   aperture and ISO are fixed once, for the whole eclipse, from the
   deepest phase you'll actually see — so only the shutter moves,
   solved from the sun's own surface brightness behind your solar
   filter, less what the low-sun air mass eats.
7. **Night sky** — reads the zenith light pollution for your location from
   David Lorenz's [Light Pollution Atlas](https://djlorenz.github.io/astronomy/lp/)
   tiles (single-pixel canvas lookup, manual Bortle override available) and
   recommends star settings: trail-free shutter via the 500 rule for your
   focal length, ISO matched to the sky brightness, plus the night's
   astronomical-darkness window, moon phase, and where the Milky Way
   core rides — visibility window, peak altitude and compass direction
   (or an honest "stays too low here" at high latitudes).

A camera-style **mode dial** next to the logo switches what the app is
answering — Daylight, Night sky, Eclipse, Settings sit at fixed points
around the rim, and a red needle turns to point at whichever is active,
always taking the shortest way round. Tap a rim icon to turn the dial
there. The chosen mode, lens and filter — and the last photo analysis —
are remembered across visits.

Each position on the dial has its own URL, so you can link, bookmark or
home-screen any of them instead of landing on whichever tab the app
resumes on:

| Link | Opens on |
| --- | --- |
| `…/#/day` | Daylight |
| `…/#/night` | Night sky |
| `…/#/eclipse` | Eclipse |
| `…/#/settings` | Settings |

A URL outranks both the remembered tab and a pinned opening tab, so a
shared link lands everyone on the same screen. Turning the dial writes
the new URL, and Back walks it one turn at a time. A bare URL keeps
behaving as before — pin first, then wherever the last visit left off.

### Light meter: integrated or isolated

Where the light reading comes from — here & now, a photo, the live
viewfinder, or your own call — is a single choice, but there are two
different UIs for making it, picked in Settings → light meter style:

- **Integrated (old, default)**: the original analog dial and
  light-source tabs, Daylight only, exactly as above. The default
  because a needle on a labelled scale and four named tabs read
  themselves; the bar below asks you to already know what two
  unlabelled vertical gradients mean.
- **Isolated (new)**: a single meter bar — a slim vertical
  strip alongside the card, at every viewport width, not a boxed panel
  of its own — present on Daylight and Night sky. (Not Eclipse: there
  the exposure comes from the solar filter and the air mass, not the
  ambient light, so a strip of ambient readings would change nothing
  you'd do.) It has three parts: a brightness thermometer (0–16 EV, candle to
  blazing sun), a warmth thermometer (artificial light at the bottom,
  cool daylight through the middle, golden-hour warm at the top —
  modeled from sun elevation and cloud when there's no photo to
  measure it from, or read straight from a photo/live capture's own
  pixels when there is), and the same four source buttons as the
  light-tabs. Pick **Manual** and the two thermometers become sliders
  you drag yourself: a grab handle rides inside the tube and the tube
  dims above it, so the same strip that reads a measurement is the one
  you set by hand — no separate panel needed. Photo and Live open their
  detail panels (upload, thumbnail, camera preview) wherever the bar
  itself is, since the bar is now the thing choosing the source.

### Settings

- **Camera body** — brand, model (free text) and sensor format. The
  format sets a crop factor that runs through the whole app: the
  circle of confusion behind depth of field, the night-sky 500-rule
  trail limit, and how much of the frame the eclipse's sun actually
  fills — every "% of the frame" number in the app is against this.
- **Lenses** — add what's in the bag (focal range, aperture range;
  leave both ends the same for a prime). With lenses on file, the DOF/
  night-sky and eclipse focal sliders widen to the kit's own range
  where it reaches that far, and **Max bokeh** solves for the fastest
  aperture your lenses can actually deliver at the current focal
  length — interpolated across a zoom's variable aperture — instead of
  a flat f/1.8.
- **Defaults** — pin a light source and an opening tab so the app
  always starts there, instead of resuming wherever the last visit
  left off.

BokehBokeh is an **installable PWA**: add it to your home screen and it
keeps working offline in the field — cached app shell, your last
forecast, manual conditions, photo metering and all pure-math tools
(DoF, ND, astro) with zero signal.

Everything runs in the browser — no build step, no backend, no keys.
Templating/reactivity by [Spektrum](https://www.npmjs.com/package/spektrum)
straight from the CDN.

## Running locally

```sh
npm start        # serves the app at http://localhost:3000
npm test         # unit tests for the exposure/solar math (node --test)
```

Or open `index.html` with any static file server.

## Hosting on GitHub Pages

Live at **<https://d-dezeeuw.github.io/bokehbokeh/>**.

The app is a single `index.html` at the repo root with relative asset
paths. Every push to `main` runs the tests and then mirrors `main` to the
`gh-pages` branch (`.github/workflows/pages.yml`), which GitHub Pages
serves.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | UI — Spektrum templates, no build step |
| `styles.css` | Warm dark theme; bokeh blur is driven by one `--bk` CSS var |
| `app.js` | State wiring: geolocation, weather fetch, presets, watches |
| `lib.js` | Pure math: solar/lunar position, eclipse circumstances, EV model, f-stop/ISO/shutter ladders |
| `test/lib.test.js` | Unit tests for `lib.js` |

## Credits

Weather & geocoding by [Open-Meteo](https://open-meteo.com) · reverse
geocoding by [BigDataCloud](https://www.bigdatacloud.com) · light pollution
data from the [Light Pollution Atlas 2024](https://djlorenz.github.io/astronomy/lp/)
by David Lorenz · reactive engine
[Spektrum](https://www.npmjs.com/package/spektrum).
