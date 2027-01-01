use std::{
    error::Error,
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
};

use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};
use symphonia::{
    core::{
        audio::SampleBuffer,
        codecs::DecoderOptions,
        errors::Error as SymphoniaError,
        formats::FormatOptions,
        io::{MediaSource, MediaSourceStream},
        meta::MetadataOptions,
        probe::Hint,
    },
    default::{get_codecs, get_probe},
};
use tinyasr::{Event, Models, Options, SAMPLE_RATE, Session, Word};

const RESAMPLE_CHUNK: usize = 1024;

struct StdinSource(io::Stdin);

impl Read for StdinSource {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.0.read(buffer)
    }
}

impl Seek for StdinSource {
    fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "radio input is not seekable",
        ))
    }
}

impl MediaSource for StdinSource {
    fn is_seekable(&self) -> bool {
        false
    }

    fn byte_len(&self) -> Option<u64> {
        None
    }
}

struct Transcriber<'m> {
    session: Session<'m>,
    input_rate: Option<u32>,
    resampler: Option<SincFixedIn<f32>>,
    pending: Vec<f32>,
}

impl<'m> Transcriber<'m> {
    fn new(models: &'m Models) -> Result<Self, Box<dyn Error>> {
        let session = Session::new(
            models,
            "fa",
            Options {
                beam: 2,
                low_cpu: true,
                ..Options::default()
            },
        )
        .map_err(io::Error::other)?;
        Ok(Self {
            session,
            input_rate: None,
            resampler: None,
            pending: Vec::with_capacity(RESAMPLE_CHUNK * 2),
        })
    }

    fn push(&mut self, samples: &[f32], sample_rate: u32) -> Result<(), Box<dyn Error>> {
        if sample_rate == 0 {
            return Err(io::Error::other("audio decoder returned a zero sample rate").into());
        }
        if self.input_rate != Some(sample_rate) {
            self.flush_resampler()?;
            self.input_rate = Some(sample_rate);
            self.resampler = if sample_rate == SAMPLE_RATE {
                None
            } else {
                Some(SincFixedIn::new(
                    f64::from(SAMPLE_RATE) / f64::from(sample_rate),
                    1.0,
                    SincInterpolationParameters {
                        sinc_len: 128,
                        f_cutoff: 0.95,
                        oversampling_factor: 128,
                        interpolation: SincInterpolationType::Linear,
                        window: WindowFunction::BlackmanHarris2,
                    },
                    RESAMPLE_CHUNK,
                    1,
                )?)
            };
        }

        if self.resampler.is_none() {
            let events = self.session.push(samples);
            self.emit(events)?;
            return Ok(());
        }

        self.pending.extend_from_slice(samples);
        self.process_available(false)
    }

    fn process_available(&mut self, pad_tail: bool) -> Result<(), Box<dyn Error>> {
        if self.resampler.is_none() {
            return Ok(());
        }

        let mut padding_sent = false;
        loop {
            let frame_count = self.resampler.as_ref().unwrap().input_frames_next();
            if self.pending.len() < frame_count {
                if !pad_tail || padding_sent {
                    break;
                }
                self.pending.resize(frame_count, 0.0);
                padding_sent = true;
            }

            let input = vec![self.pending[..frame_count].to_vec()];
            self.pending.drain(..frame_count);
            let output = self.resampler.as_mut().unwrap().process(&input, None)?;
            let events = self.session.push(&output[0]);
            self.emit(events)?;

            if pad_tail && padding_sent && self.pending.is_empty() {
                break;
            }
        }
        Ok(())
    }

    fn flush_resampler(&mut self) -> Result<(), Box<dyn Error>> {
        if self.resampler.is_some() {
            self.process_available(true)?;
            self.pending.clear();
        }
        Ok(())
    }

    fn emit(&mut self, events: Vec<Event>) -> Result<(), Box<dyn Error>> {
        for event in events {
            if let Event::Commit(words) = event {
                write_words(&words)?;
            }
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), Box<dyn Error>> {
        self.flush_resampler()?;
        let events = self.session.finish();
        self.emit(events)
    }
}

fn write_words(words: &[Word]) -> io::Result<()> {
    let mut line = String::new();
    for word in words {
        if !line.is_empty() && !word.join {
            line.push(' ');
        }
        line.push_str(&word.text);
    }
    if !line.trim().is_empty() {
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "{line}")?;
        stdout.flush()?;
    }
    Ok(())
}

fn run(asr_path: &Path, vad_path: &Path, extension: &str) -> Result<(), Box<dyn Error>> {
    let mut models = Models::load_file(asr_path, vad_path).map_err(io::Error::other)?;
    models.set_threads(
        std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1)
            .min(2),
    );
    if !models.langs().contains(&"fa") {
        return Err(io::Error::other("Persian language model is missing").into());
    }
    let mut transcriber = Transcriber::new(&models)?;
    let source = MediaSourceStream::new(Box::new(StdinSource(io::stdin())), Default::default());
    let mut hint = Hint::new();
    hint.with_extension(extension);
    let probed = get_probe().format(
        &hint,
        source,
        &FormatOptions::default(),
        &MetadataOptions::default(),
    )?;
    let mut format = probed.format;
    let track = format
        .default_track()
        .ok_or_else(|| io::Error::other("radio stream has no audio track"))?;
    let track_id = track.id;
    let mut decoder = get_codecs().make(&track.codec_params, &DecoderOptions::default())?;

    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(error)) if error.kind() == io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(error) => return Err(error.into()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(error) => return Err(error.into()),
        };
        let sample_rate = decoded.spec().rate;
        let channels = decoded.spec().channels.count();
        if channels == 0 {
            continue;
        }
        let mut samples = SampleBuffer::<f32>::new(decoded.capacity() as u64, *decoded.spec());
        samples.copy_interleaved_ref(decoded);
        let mono: Vec<f32> = samples
            .samples()
            .chunks_exact(channels)
            .map(|frame| (frame.iter().copied().sum::<f32>() / channels as f32).clamp(-1.0, 1.0))
            .collect();
        transcriber.push(&mono, sample_rate)?;
    }

    transcriber.finish()
}

fn main() {
    let mut args = std::env::args_os().skip(1);
    let Some(asr_path) = args.next() else {
        eprintln!("usage: live-transcriber <asr-model.tzf> <vad-model.onnx> <audio-extension>");
        std::process::exit(2);
    };
    let Some(vad_path) = args.next() else {
        eprintln!("usage: live-transcriber <asr-model.tzf> <vad-model.onnx> <audio-extension>");
        std::process::exit(2);
    };
    let Some(extension) = args.next() else {
        eprintln!("usage: live-transcriber <asr-model.tzf> <vad-model.onnx> <audio-extension>");
        std::process::exit(2);
    };
    if args.next().is_some() {
        eprintln!("usage: live-transcriber <asr-model.tzf> <vad-model.onnx> <audio-extension>");
        std::process::exit(2);
    }
    let extension = extension.to_string_lossy();
    if let Err(error) = run(Path::new(&asr_path), Path::new(&vad_path), &extension) {
        eprintln!("live transcriber failed: {error}");
        std::process::exit(1);
    }
}
