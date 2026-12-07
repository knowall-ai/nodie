"""One bounded CPU frame. JPEG bytes enter stdin; only features leave stdout."""
import hashlib
import io
import json
import sys
from pathlib import Path
import cv2
import numpy as np
from PIL import Image

# The usable-face gate. A detection must clear all three to produce a recognition vector.
MIN_SCORE = 0.9       # YuNet confidence
MIN_FACE_PX = 64      # shorter side of the face box, in frame pixels
MIN_SHARPNESS = 40    # variance of the Laplacian over the aligned 112x112 face crop
# Detections down to this score are counted (never used) so a debug line can say "low score".
WEAK_SCORE = 0.6
# Up to a 1080p frame (a Kinect v2 sends only 1920x1080): faces across a room need the native pixels.
MAX_SIDE = 1920
MAX_PIXELS = 1920 * 1080

class FrameEngine:
    def __init__(self, root):
        cv2.setNumThreads(1)
        manifest = json.loads((root / 'recognition/face-models.json').read_text())
        models = root / 'recognition-models/face'
        for name, item in manifest['files'].items():
            if hashlib.sha256((models / name).read_bytes()).hexdigest() != item['sha256']:
                raise ValueError('Unverified face model')
        self.model_id = manifest['files']['face_recognition_sface_2021dec.onnx']['sha256']
        self.detector = cv2.FaceDetectorYN.create(str(models / 'face_detection_yunet_2023mar.onnx'), '', (320, 240), WEAK_SCORE, 0.3, 5000)
        self.recognizer = cv2.FaceRecognizerSF.create(str(models / 'face_recognition_sface_2021dec.onnx'), '')

    def analyse(self, body):
        if len(body) > 512000 or not body.startswith(b'\xff\xd8'):
            raise ValueError('Invalid JPEG')
        with Image.open(io.BytesIO(body)) as header:
            width, height = header.size
            if width < 32 or height < 32 or max(width, height) > MAX_SIDE or width * height > MAX_PIXELS:
                raise ValueError('Invalid image dimensions')
        image = cv2.imdecode(np.frombuffer(body, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError('Invalid image')
        detector = self.detector
        detector.setInputSize((width,height))
        recognizer = self.recognizer
        _, faces = detector.detect(image)
        result = []
        # `skipped` tells guided enrolment why a detected face was not usable (never a vector).
        skipped = []
        # Below MIN_SCORE: only counted, never vectors or boxes (enrolment must not see them as people).
        weak = 0
        for face in ([] if faces is None else faces[:8]):
            if float(face[14]) < MIN_SCORE:
                weak += 1
                continue
            box = [float(v) for v in face[:4]]
            if min(face[2:4]) < MIN_FACE_PX:
                skipped.append({'box': box, 'reason': 'small'})
                continue
            crop = recognizer.alignCrop(image, face)
            gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
            sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
            # How well lit the face is (0-255 mean and spread of the aligned crop): enrolment asks for
            # more light instead of "hold still" when a dark face is the reason it looks soft.
            light = {'brightness': round(float(gray.mean()), 1), 'contrast': round(float(gray.std()), 1)}
            if sharpness < MIN_SHARPNESS:
                skipped.append({'box': box, 'reason': 'blurry', 'sharpness': round(sharpness, 1), **light})
                continue
            vector = recognizer.feature(crop).reshape(-1)
            norm = np.linalg.norm(vector)
            if len(vector) != 128 or not np.isfinite(vector).all() or norm <= 0:
                continue
            # Landmarks (right eye, left eye, nose tip, mouth corners) let enrolment estimate head turn.
            result.append({'box': box, 'vector': (vector / norm).tolist(), 'landmarks': [float(v) for v in face[4:14]], 'sharpness': round(sharpness, 1), **light})
        return {'model': self.model_id, 'size': [width, height], 'faces': result, 'skipped': skipped, 'weak': weak}

if __name__ == '__main__':
    try:
        engine=FrameEngine(Path(__file__).resolve().parents[1])
        if '--stream' in sys.argv:
            import base64
            while True:
                line=sys.stdin.buffer.readline(683000)
                if not line:break
                if not line.endswith(b'\n'):raise ValueError('Oversized frame')
                try:result=engine.analyse(base64.b64decode(line.strip(),validate=True))
                except Exception:result={'error':'Face analysis unavailable'}
                print(json.dumps(result,allow_nan=False),flush=True)
        else:
            print(json.dumps(engine.analyse(sys.stdin.buffer.read(512001)),allow_nan=False))
    except Exception:
        print('Face analysis unavailable',file=sys.stderr)
        sys.exit(1)
