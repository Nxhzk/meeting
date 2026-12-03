"""会议录音的语音压缩：压大小不压音质，小文件不动，webm 转成能拖动的 m4a。用真的 ffmpeg 生成音频。"""
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from _app import app   # 先让 _app 设好测试环境变量，再导入读配置的模块
from src.utils import audio_conversion
from src.utils.ffprobe import get_codec_info


def make_audio(path, *args):
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
                    'anoisesrc=d=20:c=pink:r=48000:a=0.3', *args, path], check=True)


@unittest.skipUnless(shutil.which('ffmpeg'), 'needs ffmpeg')
class SpeechCompressionTest(unittest.TestCase):
    def setUp(self):
        self.ctx = app.app_context()
        self.ctx.push()
        self.addCleanup(self.ctx.pop)
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)

    def test_a_big_stereo_recording_becomes_a_smaller_mono_m4a_of_the_same_length(self):
        src = os.path.join(self.dir, 'meeting.m4a')
        make_audio(src, '-ac', '2', '-c:a', 'aac', '-b:a', '192k')
        before = get_codec_info(src)
        out, mime, done = audio_conversion.compress_speech(src)
        self.assertTrue(done)
        self.assertEqual(mime, 'audio/mp4')
        self.assertTrue(out.endswith('_speech.m4a'))
        self.assertFalse(os.path.exists(src))          # 原文件按要求删掉
        after = get_codec_info(out)
        self.assertEqual((after['audio_codec'], after['channels'], int(after['sample_rate'])), ('aac', 1, 48000))
        self.assertAlmostEqual(after['duration'], before['duration'], delta=0.5)
        self.assertLess(os.path.getsize(out), before['bit_rate'] * before['duration'] / 8 * 0.5)

    def test_a_recording_that_is_already_small_is_left_alone(self):
        src = os.path.join(self.dir, 'phone.m4a')      # 手机原生录音：单声道 32k / 48kbps
        make_audio(src, '-ac', '1', '-ar', '32000', '-c:a', 'aac', '-b:a', '48k')
        self.assertEqual(audio_conversion.compress_speech(src), (src, None, False))
        self.assertTrue(os.path.exists(src))

    def test_browser_webm_becomes_a_seekable_m4a(self):
        src = os.path.join(self.dir, 'browser.webm')
        make_audio(src, '-ac', '1', '-c:a', 'libopus', '-b:a', '64k')
        out, mime, done = audio_conversion.compress_speech(src)
        self.assertTrue(done)
        self.assertEqual(get_codec_info(out)['audio_codec'], 'aac')

    def test_switched_off_nothing_changes(self):
        src = os.path.join(self.dir, 'meeting.m4a')
        make_audio(src, '-ac', '2', '-c:a', 'aac', '-b:a', '192k')
        with patch.object(audio_conversion, 'SPEECH_COMPRESS', False):
            self.assertEqual(audio_conversion.compress_speech(src), (src, None, False))

    def test_upload_for_aliyun_is_compressed_instead_of_kept_whole(self):
        from src.services.transcription.connectors.aliyun_asr import AliyunASRConnector
        src = os.path.join(self.dir, 'upload.m4a')
        make_audio(src, '-ac', '2', '-c:a', 'aac', '-b:a', '192k')
        result = audio_conversion.convert_if_needed(src, connector_specs=AliyunASRConnector.SPECIFICATIONS,
                                                    delete_original=True)
        self.assertTrue(result.was_compressed)
        self.assertLess(result.final_size, result.original_size * 0.5)
        self.assertEqual(result.mime_type, 'audio/mp4')


if __name__ == '__main__':
    unittest.main()
