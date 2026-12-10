# Test fixtures

All audio here is synthetic, created using ffmpeg (sine tones; no copyrighted material).

    ffmpeg -f lavfi -i "sine=frequency=440:duration=50" -ac 2 -c:a libmp3lame -b:a 96k -map_metadata -1 tone.mp3
    # real/r1..r4.mp3: two mixed sine tones with tremolo, 40 s, 128 kbps stereo (stand-ins for preview streams)
    ffmpeg -f lavfi -i "anullsrc=r=8000:cl=mono" -t 0.5 -c:a pcm_u8 ../../public/silence.wav
