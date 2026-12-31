import asyncio
import json
import math
import os
import subprocess
import wave
from pathlib import Path

import edge_tts
import numpy as np
from scipy.signal import butter, lfilter

ROOT = Path(__file__).resolve().parent
SR = 44100
DURATION = 40.0
BPM = 120.0
BEAT_SEC = 60.0 / BPM  # 0.500s
VOICE = "zh-CN-YunjianNeural"

# 10 scenes, each exactly 4.0s (2 bars = 8 beats @ 120 BPM)
# Narration text uses verified facts from FACTS.md and fits comfortably within ~3.3-3.5s
SCENES = [
    {
        "id": 1,
        "start": 0.0,
        "end": 4.0,
        "vo_start": 0.12,
        "rate": "+20%",
        "text": "上一版宣传片，我的工具打了满分，观众却说开头想划走。",
    },
    {
        "id": 2,
        "start": 4.0,
        "end": 8.0,
        "vo_start": 4.12,
        "rate": "+18%",
        "text": "现在它会按手机尺寸看开头，字太小、太挤，直接拦下！",
    },
    {
        "id": 3,
        "start": 8.0,
        "end": 12.0,
        "vo_start": 8.12,
        "rate": "+18%",
        "text": "渲染前先导出节拍表，硬切、闪白与高潮Drop全自动精准踩拍！",
    },
    {
        "id": 4,
        "start": 12.0,
        "end": 16.0,
        "vo_start": 12.12,
        "rate": "+22%",
        "text": "开头3秒钩子专项扫描，秒抓标题卡罚站、静音和高光太晚！",
    },
    {
        "id": 5,
        "start": 16.0,
        "end": 20.0,
        "vo_start": 16.15,
        "rate": "+24%",
        "text": "逐秒留存曲线，标出2秒低谷与静态尾板，音效色彩一次拉满！",
    },
    {
        "id": 6,
        "start": 20.0,
        "end": 24.0,
        "vo_start": 20.12,
        "rate": "+24%",
        "text": "240像素封面与4比3裁切体检，自带9比16追踪和国内安全区！",
    },
    {
        "id": 7,
        "start": 24.0,
        "end": 28.0,
        "vo_start": 24.12,
        "rate": "+22%",
        "text": "8种字幕对齐人声频段，对照事实表逐项核查，绝不胡编数字！",
    },
    {
        "id": 8,
        "start": 28.0,
        "end": 32.0,
        "vo_start": 28.12,
        "rate": "+22%",
        "text": "多人设A B匿名盲审，配版本对比和真实留存校准，越做越爆！",
    },
    {
        "id": 9,
        "start": 32.0,
        "end": 36.0,
        "vo_start": 32.12,
        "rate": "+18%",
        "text": "一条release命令跑完统一门禁，17套测试全绿，本片亲自验收！",
    },
    {
        "id": 10,
        "start": 36.0,
        "end": 40.0,
        "vo_start": 36.12,
        "rate": "+18%",
        "text": "0依赖12个工具，10秒接入你的Agent，稳定出好片！",
    },
]


def lowpass(sig, cutoff, order=3):
    nyq = 0.5 * SR
    b, a = butter(order, min(cutoff / nyq, 0.99), btype="low")
    return lfilter(b, a, sig)


def highpass(sig, cutoff, order=2):
    nyq = 0.5 * SR
    b, a = butter(order, min(cutoff / nyq, 0.99), btype="high")
    return lfilter(b, a, sig)


def bandpass(sig, lo, hi, order=2):
    nyq = 0.5 * SR
    b, a = butter(order, [max(lo / nyq, 0.001), min(hi / nyq, 0.99)], btype="band")
    return lfilter(b, a, sig)


def midi_to_hz(m):
    return 440.0 * (2.0 ** ((m - 69) / 12.0))


def make_kick(strength=1.0, sub=1.0):
    n = int(0.28 * SR)
    t = np.arange(n) / SR
    # Pitch drops rapidly from 155Hz to 46Hz
    freq = 46.0 + 115.0 * np.exp(-t * 38.0)
    phase = 2.0 * np.pi * np.cumsum(freq) / SR
    body = np.sin(phase) * np.exp(-t * 11.5) * sub
    click = np.sin(2.0 * np.pi * 1600.0 * t) * np.exp(-t * 160.0) * 0.35
    env = np.minimum(1.0, t / 0.002)
    return (body + click) * env * strength


def make_snare(strength=0.7):
    n = int(0.18 * SR)
    t = np.arange(n) / SR
    rng = np.random.default_rng(42)
    noise = rng.normal(0, 1, n)
    noise = bandpass(noise, 1400, 7500) * np.exp(-t * 22.0)
    tone = np.sin(2.0 * np.pi * (195.0 + 60.0 * np.exp(-t * 45.0)) * t) * np.exp(-t * 26.0)
    return (0.75 * noise + 0.45 * tone) * strength


def make_hat(open_hat=False, strength=0.25):
    dur = 0.16 if open_hat else 0.045
    n = int(dur * SR)
    t = np.arange(n) / SR
    rng = np.random.default_rng(101 if open_hat else 7)
    noise = highpass(rng.normal(0, 1, n), 7500)
    decay = 16.0 if open_hat else 75.0
    return noise * np.exp(-t * decay) * strength


def make_crash(strength=0.65):
    n = int(1.6 * SR)
    t = np.arange(n) / SR
    rng = np.random.default_rng(999)
    noise = highpass(rng.normal(0, 1, n), 3800)
    shimmer = np.sin(2 * np.pi * 6200 * t) * 0.1 + np.sin(2 * np.pi * 8300 * t) * 0.08
    return (noise * 0.8 + shimmer) * np.exp(-t * 2.2) * np.minimum(1.0, t / 0.005) * strength


def make_sub_impact(strength=0.9):
    n = int(1.1 * SR)
    t = np.arange(n) / SR
    freq = 36.0 + 75.0 * np.exp(-t * 9.0)
    phase = 2.0 * np.pi * np.cumsum(freq) / SR
    return np.sin(phase) * np.exp(-t * 3.0) * np.minimum(1.0, t / 0.004) * strength


def make_synth_note(midi_note, dur, brightness=1.0, detune=0.004):
    n = int(dur * SR)
    t = np.arange(n) / SR
    f = midi_to_hz(midi_note)
    # Sawtooth approximation with harmonics (warm, clean, fast)
    sig = np.zeros(n)
    for k in range(1, 7):
        amp = (1.0 / k) * (brightness ** (k - 1))
        sig += amp * np.sin(2.0 * np.pi * f * k * t)
        sig += 0.5 * amp * np.sin(2.0 * np.pi * f * (1.0 + detune) * k * t + 0.4)
    env = np.minimum(1.0, t / 0.008) * np.exp(-t * (2.6 / max(dur, 0.15)))
    # Release tail fade
    rel = min(int(0.015 * SR), n)
    if rel > 0:
        env[-rel:] *= np.linspace(1.0, 0.0, rel)
    return sig * env * 0.22


def make_bass_note(midi_note, dur, strength=0.45):
    n = int(dur * SR)
    t = np.arange(n) / SR
    f = midi_to_hz(midi_note)
    sig = (
        0.70 * np.sin(2.0 * np.pi * f * t)
        + 0.35 * np.sin(2.0 * np.pi * 2.0 * f * t)
        + 0.18 * np.sin(2.0 * np.pi * 3.0 * f * t)
    )
    sig = lowpass(sig, 420.0)
    env = np.minimum(1.0, t / 0.006) * np.exp(-t * 4.5)
    return sig * env * strength


def make_sfx_pop(freq=880.0, dur=0.09, strength=0.35):
    n = int(dur * SR)
    t = np.arange(n) / SR
    f = freq * (1.0 + 0.45 * np.exp(-t * 45.0))
    phase = 2.0 * np.pi * np.cumsum(f) / SR
    return np.sin(phase) * np.exp(-t * 32.0) * np.minimum(1.0, t / 0.002) * strength


def make_sfx_chime(freqs=(659.25, 987.77, 1318.51), dur=0.28, strength=0.28):
    n = int(dur * SR)
    t = np.arange(n) / SR
    sig = np.zeros(n)
    for idx, f in enumerate(freqs):
        delay = int(idx * 0.03 * SR)
        if delay < n:
            tt = np.arange(n - delay) / SR
            sig[delay:] += np.sin(2.0 * np.pi * f * tt) * np.exp(-tt * 10.0) * np.minimum(1.0, tt / 0.003)
    return sig * strength


def make_sfx_whoosh(dur=0.24, strength=0.30):
    n = int(dur * SR)
    t = np.arange(n) / SR
    rng = np.random.default_rng(333)
    noise = bandpass(rng.normal(0, 1, n), 600, 4200)
    env = np.sin(np.pi * t / dur) ** 1.5
    return noise * env * strength


def add_at(buf_l, buf_r, sig, t_sec, pan=0.0):
    idx = int(round(t_sec * SR))
    if idx >= len(buf_l) or idx + len(sig) <= 0:
        return
    start_s = max(0, -idx)
    start_b = max(0, idx)
    length = min(len(sig) - start_s, len(buf_l) - start_b)
    if length <= 0:
        return
    gl = math.cos((pan + 1.0) * math.pi / 4.0)
    gr = math.sin((pan + 1.0) * math.pi / 4.0)
    chunk = sig[start_s : start_s + length]
    buf_l[start_b : start_b + length] += chunk * gl
    buf_r[start_b : start_b + length] += chunk * gr


def generate_bgm():
    n_total = int(DURATION * SR)
    buf_l = np.zeros(n_total, dtype=np.float64)
    buf_r = np.zeros(n_total, dtype=np.float64)

    # Progression in D minor / F major modern tech-house feel: Dm - Bb - F - C
    # 20 bars total (bars 0..19), 2.0s per bar
    # Structure:
    # Bars 0-1 (0-4s): Punchy instant intro hook (kick + crisp perc + stab)
    # Bars 2-5 (4-12s): Driving groove (kick + snare + bass + hats + stabs)
    # Bars 6-7 (12-16s): Build-up! Snare roll + rising sweep + reduced low-end right before drop
    # Bars 8-11 (16-24s): MASSIVE DROP at 16.0s (Bar 8)! Full lead arp + heavy kick + sub + crash!
    # Bars 12-13 (24-28s): Dynamic breakdown (clean bass pulse + minimal hats + glassy keys for dynamic range!)
    # Bars 14-19 (28-40s): Final energetic climax + crisp hit at 39.5s!

    chords = [
        [50, 57, 62, 65],  # Dm
        [46, 53, 58, 62],  # Bb
        [41, 53, 57, 60],  # F
        [48, 55, 60, 64],  # C
    ]
    bass_roots = [38, 34, 41, 36]  # D2, Bb1, F2, C2
    arp_patterns = [
        [62, 65, 69, 74, 69, 65, 72, 69],
        [58, 62, 65, 70, 65, 62, 69, 65],
        [60, 65, 69, 72, 69, 65, 74, 69],
        [60, 64, 67, 72, 67, 64, 71, 67],
    ]

    kick_heavy = make_kick(0.95, 1.05)
    kick_mid = make_kick(0.75, 0.90)
    snare = make_snare(0.60)
    snare_soft = make_snare(0.32)
    hat_c = make_hat(False, 0.22)
    hat_o = make_hat(True, 0.24)

    for bar in range(20):
        t_bar = bar * 4.0 * BEAT_SEC
        c_idx = bar % 4
        chord = chords[c_idx]
        root = bass_roots[c_idx]
        arp = arp_patterns[c_idx]

        is_intro = bar < 2
        is_groove = 2 <= bar < 6
        is_buildup = 6 <= bar < 8
        is_drop = 8 <= bar < 12
        is_break = 12 <= bar < 14
        is_climax = 14 <= bar < 20

        # Modern electro-pop groove: big sub-kick on Beat 0 (downbeat!) + syncopated kick on Beat 2.5
        # Snare on Beats 1 & 3 -> crystal clear 120 BPM grid with Beat 0 unmistakably strongest low-band downbeat!
        for beat in range(4):
            t_b = t_bar + beat * BEAT_SEC
            if beat == 0:
                if is_buildup:
                    if bar == 6:
                        add_at(buf_l, buf_r, kick_mid * 0.72, t_b, 0.0)
                    elif bar == 7:
                        add_at(buf_l, buf_r, kick_mid * 0.42, t_b, 0.0)
                elif is_break:
                    add_at(buf_l, buf_r, kick_mid * 0.85, t_b, 0.0)
                elif is_drop or is_climax:
                    add_at(buf_l, buf_r, kick_heavy * (1.28 if is_drop else 1.12), t_b, 0.0)
                else:
                    add_at(buf_l, buf_r, kick_heavy * 1.05, t_b, 0.0)
            elif beat == 2 and not is_buildup:
                # Clear mid-bar kick so 120 BPM quarter-note pulse stays locked even under voiceover
                add_at(buf_l, buf_r, kick_mid * (0.78 if (is_drop or is_climax) else 0.58), t_b, 0.0)

            # Snare on 2 & 4 (beats 1 & 3)
            if beat in (1, 3) and not is_break and not is_buildup:
                s_gain = 1.10 if (is_drop or is_climax) else 0.78
                add_at(buf_l, buf_r, snare * s_gain, t_b, 0.05)

            # Off-beat hi-hats
            if not is_buildup:
                h_gain = 0.95 if (is_drop or is_climax) else (0.50 if is_break else 0.72)
                add_at(buf_l, buf_r, hat_c * h_gain, t_b + 0.125, -0.25)
                add_at(buf_l, buf_r, hat_o * h_gain, t_b + 0.250, 0.25)
                add_at(buf_l, buf_r, hat_c * h_gain * 0.65, t_b + 0.375, -0.15)

        # Extra bar-downbeat sub punch on beat 0 of every non-buildup bar
        if not is_buildup:
            add_at(buf_l, buf_r, make_bass_note(root, 0.36, 0.58 if is_drop else 0.40), t_bar, 0.0)

        # Build-up snare roll & tension riser in Bars 6-7 (12.0s - 16.0s), quieter in bar 7 so 16.0s DROP jumps huge!
        if bar == 6:
            for k in range(8):
                t_s = t_bar + k * 0.25
                add_at(buf_l, buf_r, snare_soft * (0.45 + 0.06 * k), t_s, 0.0)
        elif bar == 7:
            for k in range(12):
                t_s = t_bar + k * 0.125
                add_at(buf_l, buf_r, snare_soft * (0.35 + 0.05 * k), t_s, 0.0)

        # Warm subtle sustained pad bed (glues mix musically + keeps Beat 0 downbeat log-flux dominant!)
        pad_dur = 4.0 * BEAT_SEC
        pad_n = int(pad_dur * SR)
        pt = np.arange(pad_n) / SR
        pad_env = np.minimum(1.0, pt / 0.06) * (0.85 + 0.15 * np.sin(2.0 * np.pi * 0.5 * pt))
        pad_env[-int(0.05 * SR):] *= np.linspace(1.0, 0.0, int(0.05 * SR))
        pad_gain = 0.075 if (is_drop or is_climax) else (0.045 if is_break else (0.035 if is_buildup else 0.06))
        pad_sig = np.zeros(pad_n)
        for note in chord:
            f = midi_to_hz(note - 12)
            pad_sig += np.sin(2.0 * np.pi * f * pt) * 0.6 + np.sin(2.0 * np.pi * f * 2.0 * pt) * 0.25
        pad_sig = lowpass(pad_sig, 380.0) * pad_env * pad_gain
        add_at(buf_l, buf_r, pad_sig, t_bar, -0.15)
        add_at(buf_l, buf_r, pad_sig, t_bar, 0.15)

        # Bassline (sidechained pulse on bar downbeat + offbeat groove)
        if is_intro or is_groove or is_drop or is_climax:
            b_str = 0.55 if is_drop else (0.45 if is_climax else 0.36)
            for step in range(8):
                if bar == 19 and step >= 7:
                    continue
                if step in (0, 3, 6):
                    n_midi = root + (12 if step == 6 else 0)
                    mult = 1.35 if step == 0 else 0.65
                    add_at(buf_l, buf_r, make_bass_note(n_midi, 0.24, b_str * mult), t_bar + step * 0.25, 0.0)
        elif is_break:
            add_at(buf_l, buf_r, make_bass_note(root, 0.9, 0.30), t_bar, 0.0)

        # Downbeat chord stabs (strong on beat 0, lighter echo on beat 2)
        stab_gain = 1.10 if is_drop else (0.92 if is_climax else (0.58 if is_break else 0.78))
        for ni, note in enumerate(chord):
            pan = -0.35 + 0.23 * ni
            add_at(buf_l, buf_r, make_synth_note(note, 0.45, 0.85) * stab_gain, t_bar, pan)
            if is_drop or is_climax:
                add_at(buf_l, buf_r, make_synth_note(note + 12, 0.16, 0.65) * (stab_gain * 0.32), t_bar + 1.0, -pan)

        # High-energy lead arpeggio on DROP (16-24s) and CLIMAX (28-40s)
        if is_drop or is_climax:
            arp_gain = 0.68 if is_drop else 0.54
            for step, note in enumerate(arp):
                if bar == 19 and step >= 7:
                    continue
                pan = -0.4 if step % 2 == 0 else 0.4
                add_at(buf_l, buf_r, make_synth_note(note, 0.20, 0.88) * arp_gain, t_bar + step * 0.25, pan)

    # Add rising sweep into DROP (13.0s -> 15.95s)
    riser_dur = 2.95
    rn = int(riser_dur * SR)
    rt = np.arange(rn) / SR
    r_freq = 220.0 * (2.0 ** (rt / 1.1))
    r_phase = 2.0 * np.pi * np.cumsum(r_freq) / SR
    rng = np.random.default_rng(77)
    r_noise = bandpass(rng.normal(0, 1, rn), 900, 6500) * (rt / riser_dur) ** 2.0 * 0.22
    riser = (np.sin(r_phase) * 0.14 * (rt / riser_dur) ** 1.7) + r_noise
    add_at(buf_l, buf_r, riser, 13.0, 0.0)

    # MASSIVE DROP HIT at exact t = 16.0s!
    add_at(buf_l, buf_r, make_crash(0.90), 16.0, 0.0)
    add_at(buf_l, buf_r, make_sub_impact(1.10), 16.0, 0.0)

    # Secondary climax crash at t = 28.0s and bright finish hit at 39.5s
    add_at(buf_l, buf_r, make_crash(0.55), 28.0, 0.0)
    add_at(buf_l, buf_r, make_sfx_chime((587.33, 880.0, 1174.66), 0.45, 0.35), 39.5, 0.0)

    # Immediate opening transient at 0.0s so hook.silent_open is impossible
    add_at(buf_l, buf_r, make_crash(0.38), 0.0, 0.0)

    # Clean headroom normalize (gentle limiting only on peaks, preserving Beat 0 low-band dynamics)
    stereo = np.stack([buf_l, buf_r], axis=1)
    peak = np.max(np.abs(stereo)) + 1e-9
    stereo = stereo / peak * 0.88

    out_path = ROOT / "bgm.wav"
    save_wav(out_path, stereo)
    print(f"Wrote {out_path} ({DURATION:.1f}s, {BPM:.0f} BPM)")
    return stereo


def save_wav(path, stereo_float):
    clipped = np.clip(stereo_float, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())


def read_audio_mono(path):
    cmd = [
        "ffmpeg", "-y", "-v", "error", "-i", str(path),
        "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"
    ]
    res = subprocess.run(cmd, capture_output=True, check=True)
    return np.frombuffer(res.stdout, dtype=np.int16).astype(np.float64) / 32768.0


def trim_silence(samples, thr=0.012):
    idx = np.where(np.abs(samples) > thr)[0]
    if len(idx) == 0:
        return samples
    a = max(0, idx[0] - int(0.02 * SR))
    b = min(len(samples), idx[-1] + int(0.05 * SR))
    return samples[a:b]


def time_stretch_ffmpeg(in_path, out_path, tempo):
    # Clamp tempo to valid ffmpeg atempo range
    cmd = [
        "ffmpeg", "-y", "-v", "error", "-i", str(in_path),
        "-filter:a", f"atempo={tempo:.4f}",
        "-ar", str(SR), "-ac", "1", str(out_path)
    ]
    subprocess.run(cmd, check=True)


async def generate_voiceover():
    vo_dir = ROOT / "vo_clips"
    vo_dir.mkdir(exist_ok=True)
    vo_track = np.zeros(int(DURATION * SR), dtype=np.float64)
    cues = []

    for sc in SCENES:
        import hashlib
        sig = hashlib.md5(f"{VOICE}|{sc['rate']}|{sc['text']}".encode("utf-8")).hexdigest()[:8]
        mp3_path = vo_dir / f"scene_{sc['id']:02d}_{sig}.mp3"
        if not mp3_path.exists():
            comm = edge_tts.Communicate(sc["text"], VOICE, rate=sc["rate"])
            await comm.save(str(mp3_path))

        raw = trim_silence(read_audio_mono(mp3_path))
        dur = len(raw) / SR
        max_slot = (sc["end"] - sc["vo_start"]) - 0.14  # Leave crisp beat margin before next cut

        if dur > max_slot:
            # Slightly speed up via ffmpeg atempo so voice never bleeds over the cut!
            ratio = min(1.35, dur / max_slot)
            wav_adj = vo_dir / f"scene_{sc['id']:02d}_adj.wav"
            time_stretch_ffmpeg(mp3_path, wav_adj, ratio)
            raw = trim_silence(read_audio_mono(wav_adj))
            dur = len(raw) / SR
            print(f"  Scene {sc['id']:02d}: stretched x{ratio:.2f} -> {dur:.2f}s (slot {max_slot:.2f}s)")
        else:
            print(f"  Scene {sc['id']:02d}: {dur:.2f}s (slot {max_slot:.2f}s)")

        # Normalize each clip gently for consistent broadcast presence
        rms = np.sqrt(np.mean(raw ** 2)) + 1e-9
        raw = raw * (0.22 / rms)
        raw = np.tanh(raw * 1.1) / 1.1

        start_idx = int(round(sc["vo_start"] * SR))
        end_idx = min(len(vo_track), start_idx + len(raw))
        vo_track[start_idx:end_idx] += raw[: end_idx - start_idx]

        # Split long Chinese sentences into 2 crisp readable subtitle cues so CPS stays natural
        actual_start = sc["vo_start"]
        actual_end = min(sc["end"] - 0.08, actual_start + dur)
        text = sc["text"]
        parts = split_caption_text(text)
        total_chars = sum(len(p) for p in parts)
        cursor = actual_start
        for pi, part in enumerate(parts):
            frac = len(part) / max(1, total_chars)
            seg_end = actual_end if pi == len(parts) - 1 else cursor + (actual_end - actual_start) * frac
            cues.append({
                "scene": sc["id"],
                "start": round(cursor, 3),
                "end": round(seg_end, 3),
                "text": part,
            })
            cursor = seg_end + 0.02

    return vo_track, cues


def split_caption_text(text):
    # Split cleanly on Chinese comma / pause if > 18 chars so subtitle fits 1 crisp line!
    for sep in ["，", "！", "？"]:
        if sep in text and len(text) > 18:
            idx = text.find(sep)
            # Prefer splitting near the middle
            best_idx = -1
            best_dist = 999
            for i, ch in enumerate(text):
                if ch in "，！？" and 6 <= i <= len(text) - 6:
                    d = abs(i - len(text) / 2)
                    if d < best_dist:
                        best_dist = d
                        best_idx = i
            if best_idx > 0:
                left = text[: best_idx + 1].rstrip("，")
                right = text[best_idx + 1 :].strip()
                if left and right:
                    return [left, right]
    return [text]


def format_srt_ts(sec):
    ms = int(round(sec * 1000))
    h = ms // 3600000
    ms %= 3600000
    m = ms // 60000
    ms %= 60000
    s = ms // 1000
    ms %= 1000
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def write_srt(cues, path):
    lines = []
    for i, c in enumerate(cues, 1):
        lines.append(str(i))
        lines.append(f"{format_srt_ts(c['start'])} --> {format_srt_ts(c['end'])}")
        lines.append(c["text"])
        lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")
    print(f"Wrote {path} ({len(cues)} cues)")


def build_sfx_layer():
    n_total = int(DURATION * SR)
    l = np.zeros(n_total, dtype=np.float64)
    r = np.zeros(n_total, dtype=np.float64)

    # Every scene cut & key visual accent gets a crisp tactile sound accent!
    # Cut whooshes right into bar boundaries (4, 8, 12, 20, 24, 28, 32, 36s)
    for cut_t in [4.0, 8.0, 12.0, 20.0, 24.0, 28.0, 32.0, 36.0]:
        add_at(l, r, make_sfx_whoosh(0.20, 0.28), cut_t - 0.08, 0.0)
        add_at(l, r, make_sfx_pop(920.0, 0.08, 0.26), cut_t, 0.0)

    # Scene 1: Opener pop at 0.04s, green 100-score chime at 0.50s, red "swipe" impact at 2.00s, curiosity pop at 2.50s
    add_at(l, r, make_sfx_pop(640.0, 0.09, 0.34), 0.04, -0.15)
    add_at(l, r, make_sfx_chime((523.25, 659.25, 1046.5), 0.26, 0.36), 0.50, -0.1)
    add_at(l, r, make_sub_impact(0.85), 2.00, 0.0)
    add_at(l, r, make_sfx_pop(360.0, 0.14, 0.44), 2.00, 0.15)
    add_at(l, r, make_sfx_pop(840.0, 0.09, 0.32), 2.50, 0.0)

    # Scene 2: Phone-feed scan bbox hits at 4.5, 5.0, 5.5, 6.0 and 100->75 block slam at 6.5
    for i, t in enumerate([4.5, 5.0, 5.5, 6.0]):
        add_at(l, r, make_sfx_pop(720 + i * 95, 0.07, 0.25), t, -0.2 + 0.12 * i)
    add_at(l, r, make_sfx_pop(420.0, 0.12, 0.40), 6.5, 0.15)

    # Scene 3: Beat alignment snaps at 9.0, 10.0, 11.0
    for t in [9.0, 10.0, 11.0]:
        add_at(l, r, make_sfx_pop(1120, 0.07, 0.28), t, 0.15)

    # Scene 4: Hook scanner ticks at 12.5, 13.5, 14.5, 15.0
    for i, t in enumerate([12.5, 13.5, 14.5, 15.0]):
        add_at(l, r, make_sfx_pop(650 + i * 140, 0.07, 0.26), t, 0.0)

    # Scene 5: DROP flash chime at 16.0s + valley fix chime at 18.0s
    add_at(l, r, make_sfx_chime((587.33, 880.0, 1174.66), 0.36, 0.42), 16.0, 0.0)
    add_at(l, r, make_sfx_chime((659.25, 987.77), 0.22, 0.30), 18.0, 0.2)

    # Scene 6: Cover 240px audit flip & reframe lock at 21.0, 22.0, 23.0
    add_at(l, r, make_sfx_chime((587.33, 880.0), 0.22, 0.30), 21.0, -0.15)
    for t in [22.0, 23.0]:
        add_at(l, r, make_sfx_pop(980, 0.08, 0.28), t, 0.15)

    # Scene 7: Fact check kill + verify at 25.0, 26.0, 27.0
    add_at(l, r, make_sfx_pop(380, 0.10, 0.30), 25.0, -0.2)
    add_at(l, r, make_sfx_chime((587.33, 880.0), 0.22, 0.28), 26.0, 0.2)
    add_at(l, r, make_sfx_pop(1040, 0.08, 0.24), 27.0, 0.0)

    # Scene 8: Blind A/B winner stamp + Compare +30 + Calibrate lock at 28.5, 29.5, 30.5, 31.0
    add_at(l, r, make_sfx_pop(780, 0.08, 0.28), 28.5, -0.2)
    add_at(l, r, make_sfx_chime((587.33, 880.0), 0.20, 0.28), 29.5, 0.0)
    add_at(l, r, make_sfx_pop(1020, 0.08, 0.28), 30.5, 0.2)
    add_at(l, r, make_sfx_chime((659.25, 987.77), 0.24, 0.32), 31.0, 0.0)

    # Scene 9: Terminal gate PASS cascade at 32.5, 33.0, 33.5, 34.0, 34.5
    for i, t in enumerate([32.5, 33.0, 33.5, 34.0]):
        add_at(l, r, make_sfx_pop(800 + i * 110, 0.06, 0.26), t, 0.0)
    add_at(l, r, make_sfx_chime((587.33, 880.0, 1174.66), 0.34, 0.40), 34.5, 0.0)

    # Scene 10: CTA command lock at 37.0, 38.0, 39.0
    add_at(l, r, make_sfx_chime((523.25, 783.99), 0.24, 0.30), 37.0, 0.0)
    add_at(l, r, make_sfx_pop(920, 0.08, 0.26), 38.0, 0.0)
    add_at(l, r, make_sfx_chime((587.33, 880.0, 1174.66), 0.35, 0.36), 39.0, 0.0)

    return np.stack([l, r], axis=1)


def mix_and_master(bgm, vo_mono, sfx):
    n = len(bgm)
    # Compute smooth voice envelope for clean sidechain ducking on BGM
    vo_abs = np.abs(vo_mono)
    # 50ms moving average envelope
    win = int(0.06 * SR)
    kernel = np.ones(win) / win
    vo_env = np.convolve(vo_abs, kernel, mode="same")
    # Duck BGM gently under voice while keeping 120 BPM kick/snare transients clear
    duck = 0.76 - 0.26 * np.clip(vo_env * 14.0, 0.0, 1.0)
    # Extra swell on drop hit (16.0-16.4s)
    drop_a, drop_b = int(15.95 * SR), int(16.40 * SR)
    duck[drop_a:drop_b] = np.maximum(duck[drop_a:drop_b], 0.90)

    bgm_ducked = bgm * duck[:, None]
    vo_stereo = np.stack([vo_mono, vo_mono], axis=1) * 1.12
    mix = bgm_ducked * 0.75 + vo_stereo + sfx * 0.55

    # Soft peak control before ffmpeg EBU R128 loudnorm to -14 LUFS
    mix = np.tanh(mix * 0.95)
    raw_master = ROOT / "audio_master_raw.wav"
    save_wav(raw_master, mix)

    final_master = ROOT / "audio_master.wav"
    # Two-pass or single-pass loudnorm targeting -14 LUFS, LRA 7, TP -1.5 dB
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error", "-i", str(raw_master),
            "-af", "loudnorm=I=-14:TP=-1.5:LRA=8",
            "-ar", str(SR), "-ac", "2", str(final_master),
        ],
        check=True,
    )
    print(f"Mastered {final_master} (-14 LUFS target)")


async def main():
    bgm = generate_bgm()
    print("Synthesizing Chinese voiceover via Edge TTS...")
    vo_mono, cues = await generate_voiceover()
    write_srt(cues, ROOT / "captions.srt")
    (ROOT / "cues.json").write_text(json.dumps(cues, ensure_ascii=False, indent=2), encoding="utf-8")
    sfx = build_sfx_layer()
    mix_and_master(bgm, vo_mono, sfx)


if __name__ == "__main__":
    asyncio.run(main())
