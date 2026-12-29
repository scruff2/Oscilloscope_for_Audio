# Audio Oscilloscope

Two-channel oscilloscope for microphones. Double-click **Start Oscilloscope.bat** (needs Python and Chrome or Edge),
then choose **Connect microphones**. Audio stays on this computer and is saved to disk only when
you export it.

![Main window: a 1 kHz sine and a 250 Hz square wave above their spectrum, with measurements below and controls on the right](docs/overview.png)
*Two built-in test signals and their spectrum. The square wave shows only odd harmonics, as it should.*

## On the display
- Drag a marker, the trigger level (T, right edge) or a channel's zero line (A/B/M, left edge).
- Drag anywhere else to move the waveform sideways. The mouse wheel changes time/div.
- Left/right arrow keys nudge the last marker you used. Hold Shift for bigger steps.

![Two sine waves and their sum, with markers A1 and A2 one period apart and B1 on channel B](docs/markers.png)
*Markers measure frequency, delay and phase: channel B is 250 µs, or 90°, behind A. The pink trace is A+B.*

## Measurements and spectrum
- Vpp, RMS and frequency are measured over what is on screen, or over 0.2 s if the screen shows less. "Freq --" means
  the sound has no steady pitch.
- In Auto trigger mode the spectrum follows the newest sound. In Normal and Single, or when stopped, it is centred on
  the middle of the screen, so you can look at one captured event. Point at a peak to read it.
- 0 dB is a full-scale sine wave. A larger FFT size separates close frequencies better but reacts more slowly.

## Averaging and persistence
- **Average** combines 4, 16 or 64 triggered sweeps. Random noise drops by 2, 4 or 8 times, and a repeating waveform
  stays. Markers and the CSV use the averaged waveform. Vpp, RMS, frequency and the spectrum still describe the live sound.
- **Persist** keeps earlier sweeps on screen, dimmed, so a rare glitch stays visible for 1 s, 5 s or until you clear it.
- Both need a trigger, so they pause while the display rolls. Changing the time or trigger settings starts them over.

![Channel A with faint glitches around a steady sine, and channel B with a smooth averaged line inside a wide band of noise](docs/averaging-persistence.png)
*A simulated microphone. On A, persistence keeps rare glitches visible. On B, the bright average rises out of the noise.*

## Exporting data
- **CSV**: the samples on screen, for A, B and Math, with time in seconds from the trigger.
- **WAV**: channels A and B as 32-bit float at 48 kHz, either on screen or everything since the last Run (43 s at most).
- **Spectrum CSV**: the level in dB at every frequency. It appears when the spectrum is on.
- Calibration and clap alignment are included in the exported data when they are switched on.

## Aligning two microphones
Hold them side by side, press **Align with a clap**, and clap once after a second. Alignment works for delays up to
0.5 s and is cleared when you change a source or reload, because device delays change each time.

## Good to know
- **Volts:** a USB microphone sends numbers, not volts, so 1 V here means digital full scale.
- **Calibration** corrects frequency response only, not absolute sound level. For another microphone, add its file
  as `Microphones/<name as Windows shows it>/<file>.txt` with `frequency  dB` on each line, then reload the page.
- **Two USB microphones** have separate clocks, so they drift apart slowly even after alignment. Align again before
  a careful measurement. For exact timing use one two-input audio interface: pick it for both channels, with input 1 for A and input 2 for B.
- **Auto trigger mode** rolls continuously at 100 ms/div and slower. Use Normal or Single to trigger there.
- Sampling is 48 kHz, so nothing above 24 kHz is visible.

Tests: `node tests/run.js`

## License
[MIT](LICENSE)
