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

A **Daylight / Night sky / Eclipse** tab row switches what the app is
answering; inside Daylight, a second row picks where the light reading
comes from (here & now, a photo, the live viewfinder, or your own call).
The chosen tabs, lens and filter — and the last photo analysis — are
remembered across visits.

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
