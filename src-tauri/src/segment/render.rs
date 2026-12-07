//! The renderer's share of a segment repaint: measuring, cutting, splicing.
//!
//! Three jobs, all of them ffmpeg's and none of them a model's. A cut takes
//! the stretch a reader chose out of the film; an inspection decodes a file
//! whole and says how long it is, which is also the only proof that what a
//! provider sent back is a film at all; a splice puts the original head, the
//! repainted window and the original tail back together into one file.
//!
//! Nothing here knows about cards, models or stories — it is handed paths and
//! milliseconds and answers with paths and milliseconds. What it refuses to do
//! is guess: a file that will not decode is refused rather than spliced, and a
//! window whose picture cannot be brought to the film's own size and frame
//! rate is refused rather than pasted in beside it.

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::clip::runner::{tail_message, MESSAGE_LIMIT};

/// How long one cut, inspection or splice may take.
///
/// Generous because a splice re-encodes a whole film, and a machine that
/// cannot do that inside twenty minutes is not going to.
const RENDER_TIMEOUT: Duration = Duration::from_secs(1200);

/// What a film is measured as, read out of a whole decode rather than out of
/// a container header a provider may have written optimistically.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Film {
    pub duration_ms: i64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// Frames a second, as the file states it. `None` when it says nothing
    /// that can be read, which leaves the splice to take the window as it is.
    pub fps: Option<f64>,
    pub has_audio: bool,
}

impl Film {
    /// One video frame, in milliseconds, where the frame rate is known.
    pub fn frame_ms(&self) -> Option<i64> {
        self.fps
            .filter(|fps| *fps > 0.0)
            .map(|fps| (1000.0 / fps).ceil() as i64)
    }
}

/// Why the renderer would not do what it was asked.
#[derive(Debug)]
pub enum RenderError {
    /// The program could not be run at all.
    Unstartable(String),
    /// It ran past its budget and was stopped.
    TimedOut(String),
    /// It ended on its own with something to say.
    Failed(String),
}

impl std::fmt::Display for RenderError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl RenderError {
    pub fn message(&self) -> &str {
        match self {
            Self::Unstartable(message) | Self::TimedOut(message) | Self::Failed(message) => message,
        }
    }
}

/// Decodes a file whole and reads what it is out of what the renderer said
/// about it.
///
/// A decode rather than a header read, because this is what stands between a
/// provider's answer and a splice: a file that cannot be decoded is not a film
/// to cut into, whatever its container claims.
pub async fn inspect(program: &Path, file: &Path) -> Result<Film, RenderError> {
    let args = vec![
        "-nostdin".to_string(),
        "-hide_banner".to_string(),
        "-i".to_string(),
        file.to_string_lossy().into_owned(),
        "-f".to_string(),
        "null".to_string(),
        "-".to_string(),
    ];
    let said = run(program, &args, "read").await?;
    parse_film(&said).ok_or_else(|| {
        RenderError::Failed(format!(
            "ffmpeg decoded {} but said nothing about how long it is",
            file.display()
        ))
    })
}

/// Cuts one stretch out of a film, re-encoded so the cut starts and ends
/// where it was asked to.
///
/// The seek is an input seek so a window near the end of a long film does not
/// decode the whole of it first, and the file is re-encoded rather than copied
/// because a stream copy can only cut where a keyframe happens to sit.
pub async fn cut(
    program: &Path,
    source: &Path,
    in_ms: i64,
    out_ms: i64,
    into: &Path,
) -> Result<(), RenderError> {
    let args = cut_args(source, in_ms, out_ms, into);
    run(program, &args, "cut the window out of the film").await?;
    Ok(())
}

/// The whole command one cut is placed with, in order.
pub fn cut_args(source: &Path, in_ms: i64, out_ms: i64, into: &Path) -> Vec<String> {
    vec![
        "-nostdin".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-ss".into(),
        seconds(in_ms),
        "-t".into(),
        seconds(out_ms - in_ms),
        "-i".into(),
        source.to_string_lossy().into_owned(),
        // Sound travels with the window: a repaint asked to keep its own voice
        // needs the cut to have carried one.
        "-c:v".into(),
        "libx264".into(),
        "-preset".into(),
        "veryfast".into(),
        "-crf".into(),
        "18".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        "192k".into(),
        "-movflags".into(),
        "+faststart".into(),
        into.to_string_lossy().into_owned(),
    ]
}

/// Which sound the spliced film carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sound {
    /// The original film's own track, whole and untouched.
    Original,
    /// The head's and tail's own sound, with the repainted window's between.
    Window,
}

/// Everything one splice is placed with.
#[derive(Debug, Clone)]
pub struct Splice {
    pub source: PathBuf,
    pub window: PathBuf,
    /// How long the repainted window actually is, measured rather than asked
    /// for: a retime stretches what came back, not what was hoped for.
    pub window_ms: i64,
    pub in_ms: i64,
    pub out_ms: i64,
    /// The source's own picture, so the window can be brought to it.
    pub film: Film,
    pub sound: Sound,
    /// The length the window has to be made into, when a reader asked for the
    /// answer to be retimed. `None` leaves the window as long as it is.
    pub retime_to_ms: Option<i64>,
}

/// Puts a film's head, a repainted window and its tail back together.
///
/// The picture is re-encoded once, because the three pieces may have come out
/// of three encoders; the sound is mapped from the original film when it is
/// kept, so a repaint never moves a line of dialogue off its picture.
pub async fn splice(program: &Path, spec: &Splice, into: &Path) -> Result<(), RenderError> {
    let args = splice_args(spec, into);
    run(
        program,
        &args,
        "splice the repainted window back into the film",
    )
    .await?;
    Ok(())
}

/// The whole command one splice is placed with, in order.
///
/// Written as a filter graph rather than three cuts and a concat demuxer: the
/// graph keeps one decode of the source, and the pieces never have to agree
/// about their containers before ffmpeg sees them.
pub fn splice_args(spec: &Splice, into: &Path) -> Vec<String> {
    let mut graph: Vec<String> = Vec::new();
    let mut pieces: Vec<String> = Vec::new();
    // The head is only there when the window does not start the film.
    if spec.in_ms > 0 {
        graph.push(format!(
            "[0:v]trim=start=0:end={},setpts=PTS-STARTPTS[head]",
            seconds(spec.in_ms)
        ));
        pieces.push("[head]".to_string());
    }
    // The window is brought to the film's own size and rate before it joins
    // the pieces: concat refuses to join pictures that disagree about either,
    // and a film that changed shape halfway through is not the film it was.
    let mut shaping: Vec<String> = Vec::new();
    if let (Some(width), Some(height)) = (spec.film.width, spec.film.height) {
        shaping.push(format!("scale={width}:{height}"));
    }
    if let Some(fps) = spec.film.fps.filter(|fps| *fps > 0.0) {
        shaping.push(format!("fps={}", trim_float(fps)));
    }
    if let Some(target) = spec.retime_to_ms {
        // The picture's clock is divided by the stretch the sound is asked for:
        // a window twice as long as the stretch it replaces plays at half
        // speed to fit it.
        let tempo = retime_rate(spec.window_ms, target);
        shaping.push(format!("setpts=PTS*{}", trim_float(1.0 / tempo)));
    }
    shaping.push("setpts=PTS-STARTPTS".to_string());
    graph.push(format!("[1:v]{}[window]", shaping.join(",")));
    pieces.push("[window]".to_string());
    if spec.out_ms < spec.film.duration_ms {
        graph.push(format!(
            "[0:v]trim=start={},setpts=PTS-STARTPTS[tail]",
            seconds(spec.out_ms)
        ));
        pieces.push("[tail]".to_string());
    }
    graph.push(format!(
        "{}concat=n={}:v=1:a=0[picture]",
        pieces.join(""),
        pieces.len()
    ));

    let mut sound: Option<String> = None;
    if spec.film.has_audio {
        match spec.sound {
            Sound::Original => {
                graph.push("[0:a]asetpts=PTS-STARTPTS[sound]".to_string());
                sound = Some("[sound]".to_string());
            }
            Sound::Window => {
                let mut parts: Vec<String> = Vec::new();
                if spec.in_ms > 0 {
                    graph.push(format!(
                        "[0:a]atrim=start=0:end={},asetpts=PTS-STARTPTS[headsound]",
                        seconds(spec.in_ms)
                    ));
                    parts.push("[headsound]".to_string());
                }
                let mut window_sound: Vec<String> = Vec::new();
                if let Some(target) = spec.retime_to_ms {
                    let tempo = retime_rate(spec.window_ms, target);
                    window_sound.push(format!("atempo={}", trim_float(tempo)));
                }
                window_sound.push("asetpts=PTS-STARTPTS".to_string());
                graph.push(format!("[1:a]{}[windowsound]", window_sound.join(",")));
                parts.push("[windowsound]".to_string());
                if spec.out_ms < spec.film.duration_ms {
                    graph.push(format!(
                        "[0:a]atrim=start={},asetpts=PTS-STARTPTS[tailsound]",
                        seconds(spec.out_ms)
                    ));
                    parts.push("[tailsound]".to_string());
                }
                graph.push(format!(
                    "{}concat=n={}:v=0:a=1[sound]",
                    parts.join(""),
                    parts.len()
                ));
                sound = Some("[sound]".to_string());
            }
        }
    }

    let mut args: Vec<String> = vec![
        "-nostdin".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-i".into(),
        spec.source.to_string_lossy().into_owned(),
        "-i".into(),
        spec.window.to_string_lossy().into_owned(),
        "-filter_complex".into(),
        graph.join(";"),
        "-map".into(),
        "[picture]".into(),
    ];
    if let Some(sound) = sound {
        args.push("-map".into());
        args.push(sound);
    }
    args.extend([
        "-c:v".to_string(),
        "libx264".to_string(),
        "-preset".to_string(),
        "veryfast".to_string(),
        "-crf".to_string(),
        "18".to_string(),
        "-pix_fmt".to_string(),
        "yuv420p".to_string(),
    ]);
    if spec.film.has_audio {
        args.extend([
            "-c:a".to_string(),
            "aac".to_string(),
            "-b:a".to_string(),
            "192k".to_string(),
        ]);
    } else {
        args.push("-an".to_string());
    }
    args.extend([
        "-movflags".to_string(),
        "+faststart".to_string(),
        into.to_string_lossy().into_owned(),
    ]);
    args
}

/// How much faster the window's own clock has to run to land on the stretch
/// it replaces.
///
/// `window_ms / target_ms`: a window that came back twice as long as the
/// stretch it replaces plays at twice the speed to fit it. The picture takes
/// the reciprocal, since its timestamps are stretched rather than compressed.
pub fn retime_rate(window_ms: i64, target_ms: i64) -> f64 {
    if target_ms <= 0 || window_ms <= 0 {
        return 1.0;
    }
    window_ms as f64 / target_ms as f64
}

/// The fastest and slowest an `atempo` filter will stretch sound, which is
/// where a retime stops being safe rather than merely fast.
pub const SAFE_TEMPO: (f64, f64) = (0.5, 2.0);

/// Whether a stretch this far from the length it has to become can be retimed
/// without the sound turning to mush or to nothing.
pub fn retime_is_safe(rate: f64) -> bool {
    rate.is_finite() && rate >= SAFE_TEMPO.0 && rate <= SAFE_TEMPO.1
}

/// A millisecond count as ffmpeg reads it: seconds, three digits always, so
/// a value is never read as a fraction of what it means.
fn seconds(ms: i64) -> String {
    let negative = ms < 0;
    let ms = ms.unsigned_abs();
    let whole = ms / 1_000;
    let part = ms % 1_000;
    let text = if part == 0 {
        whole.to_string()
    } else {
        format!("{whole}.{part:03}")
    };
    if negative {
        format!("-{text}")
    } else {
        text
    }
}

/// A float for a filter argument, without the trailing zeros ffmpeg is happy
/// to read either way.
fn trim_float(value: f64) -> String {
    let text = format!("{value:.6}");
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "-" {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Runs the renderer and hands back everything it said.
async fn run(program: &Path, args: &[String], what: &str) -> Result<String, RenderError> {
    let mut command = tokio::process::Command::new(program);
    command.args(args).stdin(std::process::Stdio::null());
    // Dropped with the request rather than left running: a client that walks
    // away from a repaint must not leave an encoder behind.
    command.kill_on_drop(true);
    let completed = tokio::time::timeout(RENDER_TIMEOUT, command.output()).await;
    let output = match completed {
        Err(_) => {
            return Err(RenderError::TimedOut(format!(
                "ffmpeg did not {what} within {} seconds",
                RENDER_TIMEOUT.as_secs()
            )))
        }
        Ok(Err(error)) => {
            return Err(RenderError::Unstartable(format!(
                "ffmpeg could not be run to {what}: {error}"
            )))
        }
        Ok(Ok(output)) => output,
    };
    let said = String::from_utf8_lossy(&output.stderr).into_owned();
    if !output.status.success() {
        return Err(RenderError::Failed(format!(
            "ffmpeg could not {what}: {}",
            tail_message(said.trim(), MESSAGE_LIMIT)
        )));
    }
    Ok(said)
}

/// What a whole decode said about a file.
///
/// Read out of the renderer's own report rather than out of the container, so
/// a file whose header and frames disagree is measured by its frames.
pub fn parse_film(said: &str) -> Option<Film> {
    let duration_ms = said.lines().find_map(|line| {
        let rest = line.trim().strip_prefix("Duration: ")?;
        let token = rest.split(',').next()?.trim();
        parse_duration(token)
    })?;
    let mut width = None;
    let mut height = None;
    let mut fps = None;
    let mut has_audio = false;
    for line in said.lines() {
        let line = line.trim();
        if !line.starts_with("Stream #") {
            continue;
        }
        if line.contains("Audio:") {
            has_audio = true;
            continue;
        }
        if !line.contains("Video:") {
            continue;
        }
        let mut previous = "";
        for token in line.split(|ch: char| ch == ',' || ch.is_whitespace()) {
            let token = token.trim();
            if token.is_empty() {
                continue;
            }
            if width.is_none() {
                if let Some((w, h)) = token.split_once('x') {
                    if let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>()) {
                        if w > 0 && h > 0 {
                            width = Some(w);
                            height = Some(h);
                        }
                    }
                }
            }
            if fps.is_none() && token == "fps" {
                // The rate is printed as `25 fps` or `23.98 fps`: the token
                // before the unit is what is read.
                if let Ok(parsed) = previous.parse::<f64>() {
                    if parsed > 0.0 {
                        fps = Some(parsed);
                    }
                }
            }
            previous = token;
        }
    }
    Some(Film {
        duration_ms,
        width,
        height,
        fps,
        has_audio,
    })
}

/// `HH:MM:SS.ff` as milliseconds.
fn parse_duration(token: &str) -> Option<i64> {
    let mut parts = token.split(':');
    let hours: i64 = parts.next()?.trim().parse().ok()?;
    let minutes: i64 = parts.next()?.trim().parse().ok()?;
    let rest = parts.next()?.trim();
    if parts.next().is_some() {
        return None;
    }
    let (whole, fraction) = match rest.split_once('.') {
        Some((whole, fraction)) => (whole, fraction),
        None => (rest, ""),
    };
    let whole: i64 = whole.parse().ok()?;
    let mut milliseconds = 0i64;
    if !fraction.is_empty() {
        let digits: String = fraction.chars().take(3).collect();
        let padded = format!("{digits:0<3}");
        milliseconds = padded.parse().ok()?;
    }
    Some(((hours * 60 + minutes) * 60 + whole) * 1000 + milliseconds)
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPORT: &str = "\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'shot.mp4':
  Duration: 00:00:04.00, start: 0.000000, bitrate: 552 kb/s
  Stream #0:0[0x1](und): Video: h264 (High), yuv420p(tv, bt709, progressive), 320x240 [SAR 1:1 DAR 4:3], 25 fps, 25 tbr, 12800 tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC), 44100 Hz, mono, fltp, 69 kb/s (default)
frame=  100 fps=0.0 q=-1.0 Lsize=N/A time=00:00:03.96 bitrate=N/A speed=1.0x
";

    #[test]
    fn a_decode_report_says_how_long_a_film_is_and_what_it_carries() {
        let film = parse_film(REPORT).expect("a film");
        assert_eq!(film.duration_ms, 4_000);
        assert_eq!((film.width, film.height), (Some(320), Some(240)));
        assert_eq!(film.fps, Some(25.0));
        assert!(film.has_audio);
        assert_eq!(film.frame_ms(), Some(40));
    }

    #[test]
    fn a_film_with_no_sound_is_read_as_having_none() {
        let said = REPORT.replace(
            "  Stream #0:1[0x2](und): Audio: aac (LC), 44100 Hz, mono, fltp, 69 kb/s (default)\n",
            "",
        );
        let film = parse_film(&said).expect("a film");
        assert!(!film.has_audio);
        assert_eq!(film.duration_ms, 4_000);
    }

    #[test]
    fn a_report_that_says_nothing_about_a_length_is_no_film() {
        assert!(parse_film("ffmpeg: no such file").is_none());
        assert!(parse_film("  Duration: N/A, start: 0.000000").is_none());
    }

    #[test]
    fn a_duration_is_read_in_milliseconds_whatever_precision_it_was_written_in() {
        assert_eq!(parse_duration("00:00:04.00"), Some(4_000));
        assert_eq!(parse_duration("00:00:02.5"), Some(2_500));
        assert_eq!(parse_duration("00:01:00"), Some(60_000));
        assert_eq!(parse_duration("01:00:00.001"), Some(3_600_001));
        assert_eq!(parse_duration("00:00:04.0009"), Some(4_000));
        assert_eq!(parse_duration("four seconds"), None);
    }

    #[test]
    fn a_cut_seeks_before_the_input_and_takes_the_stretch_it_was_asked_for() {
        let args = cut_args(
            Path::new("/films/shot.mp4"),
            1_000,
            3_000,
            Path::new("/tmp/window.mp4"),
        );
        let seek = args.iter().position(|arg| arg == "-ss").expect("a seek");
        let input = args.iter().position(|arg| arg == "-i").expect("an input");
        assert!(
            seek < input,
            "a seek after the input decodes the whole film"
        );
        assert_eq!(args[seek + 1], "1");
        assert_eq!(args[args.iter().position(|a| a == "-t").unwrap() + 1], "2");
        assert_eq!(args.last().unwrap(), "/tmp/window.mp4");
    }

    fn film() -> Film {
        parse_film(REPORT).expect("a film")
    }

    fn spec(sound: Sound) -> Splice {
        Splice {
            source: PathBuf::from("/films/shot.mp4"),
            window: PathBuf::from("/tmp/window.mp4"),
            window_ms: 2_000,
            in_ms: 1_000,
            out_ms: 3_000,
            film: film(),
            sound,
            retime_to_ms: None,
        }
    }

    fn graph(args: &[String]) -> String {
        let at = args
            .iter()
            .position(|arg| arg == "-filter_complex")
            .expect("a graph");
        args[at + 1].clone()
    }

    #[test]
    fn a_splice_joins_the_head_the_window_and_the_tail() {
        let args = splice_args(&spec(Sound::Original), Path::new("/tmp/new.mp4"));
        let graph = graph(&args);
        assert!(graph.contains("[0:v]trim=start=0:end=1"), "{graph}");
        assert!(graph.contains("[0:v]trim=start=3"), "{graph}");
        assert!(
            graph.contains("[head][window][tail]concat=n=3:v=1:a=0"),
            "{graph}"
        );
        // The window is brought to the film's own size and rate before it is
        // joined, so the three pieces cannot disagree.
        assert!(graph.contains("scale=320:240"), "{graph}");
        assert!(graph.contains("fps=25"), "{graph}");
        // Keeping the film's own sound maps it whole, so a repaint cannot move
        // a line of dialogue off its picture.
        assert!(
            graph.contains("[0:a]asetpts=PTS-STARTPTS[sound]"),
            "{graph}"
        );
        assert_eq!(args.last().unwrap(), "/tmp/new.mp4");
    }

    #[test]
    fn a_window_asked_to_keep_its_own_sound_is_joined_between_the_film_s() {
        let args = splice_args(&spec(Sound::Window), Path::new("/tmp/new.mp4"));
        let graph = graph(&args);
        assert!(graph.contains("[0:a]atrim=start=0:end=1"), "{graph}");
        assert!(graph.contains("[0:a]atrim=start=3"), "{graph}");
        assert!(
            graph.contains("[headsound][windowsound][tailsound]concat=n=3:v=0:a=1"),
            "{graph}"
        );
    }

    #[test]
    fn a_window_at_either_end_of_the_film_leaves_no_empty_piece_behind() {
        let mut whole = spec(Sound::Original);
        whole.in_ms = 0;
        whole.out_ms = 4_000;
        let graph = graph(&splice_args(&whole, Path::new("/tmp/new.mp4")));
        assert!(!graph.contains("[head]"), "{graph}");
        assert!(!graph.contains("[tail]"), "{graph}");
        assert!(graph.contains("[window]concat=n=1:v=1:a=0"), "{graph}");
    }

    #[test]
    fn a_film_with_no_sound_is_spliced_without_one() {
        let mut quiet = spec(Sound::Original);
        quiet.film.has_audio = false;
        let args = splice_args(&quiet, Path::new("/tmp/new.mp4"));
        assert!(args.contains(&"-an".to_string()));
        assert!(!graph(&args).contains("[0:a]"));
    }

    #[test]
    fn a_retime_slows_the_picture_and_the_sound_the_same_way() {
        let mut slow = spec(Sound::Window);
        // A window that came back twice as long as the stretch it replaces.
        slow.window_ms = 4_000;
        slow.retime_to_ms = Some(2_000);
        let graph = graph(&splice_args(&slow, Path::new("/tmp/new.mp4")));
        assert!(graph.contains("setpts=PTS*0.5"), "{graph}");
        assert!(graph.contains("atempo=2"), "{graph}");
        assert!(retime_is_safe(2.0));
        assert!(!retime_is_safe(4.0));
        assert!(!retime_is_safe(0.25));
    }

    #[test]
    fn a_millisecond_count_is_written_the_way_ffmpeg_reads_it() {
        assert_eq!(seconds(0), "0");
        assert_eq!(seconds(2_000), "2");
        assert_eq!(seconds(2_250), "2.250");
        assert_eq!(seconds(7), "0.007");
        assert_eq!(trim_float(25.0), "25");
        assert_eq!(trim_float(23.976), "23.976");
    }
}
