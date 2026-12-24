"""Peak-aligned six-axis stroke features shared by capture, evaluation and the game."""
from bisect import bisect_left
from collections import defaultdict, deque
import json
import math

POINTS = 32
AXES = 6
STEP_MS = 5


class StrokeWindow:
    def __init__(self):
        self.samples = deque(maxlen=256)

    def push(self, fields):
        if len(fields) != 12:
            return
        stamp = int(fields[1])
        if self.samples and stamp <= self.samples[-1][0]:
            self.samples.clear()
        # Accelerometer in mg, filtered gyroscope in 0.1 dps.
        self.samples.append((stamp, tuple(int(fields[i]) for i in (2, 3, 4, 8, 9, 10))))

    def feature(self, stamp, age):
        # G precedes R for the current sample. End one sample before the peak.
        first = stamp - age - POINTS * STEP_MS
        rows = list(self.samples)
        times = [r[0] for r in rows]
        values = []
        for k in range(POINTS):
            t = first + STEP_MS * k
            i = bisect_left(times, t)
            if i == len(rows):
                return None
            if times[i] == t:
                if i and times[i] - times[i-1] > 8 and k:
                    return None
                values.append(rows[i][1])
                continue
            if i == 0 or times[i] - times[i-1] > 8:
                return None
            w = (t-times[i-1]) / (times[i]-times[i-1])
            values.append(tuple(a + w*(b-a) for a,b in zip(rows[i-1][1], rows[i][1])))
        base = values[0]
        centered = [tuple(v[i]-base[i] if i < 3 else v[i] for i in range(AXES)) for v in values]
        scale = [max(1, max(abs(v[i]) for v in centered for i in group))
                 for group in ((0, 1, 2), (3, 4, 5))]
        if scale[1] < 10:
            return None
        return [round(v[i] / scale[i//3], 5) for v in centered for i in range(AXES)]


def read_model(path):
    groups = defaultdict(list)
    with open(path, encoding="utf-8") as f:
        for line in f:
            row = json.loads(line)
            if row["split"] != "train" or row["feature"] is None:
                continue
            feat = row["feature"]
            if row["label"] not in range(1, 5) or len(feat) != POINTS*AXES or not all(map(math.isfinite, feat)):
                raise ValueError("Invalid training example")
            groups[(row["uid"], row["label"])].append(feat)
    model = defaultdict(dict)
    for (uid, cls), vectors in groups.items():
        model[uid][cls] = [sum(col)/len(vectors) for col in zip(*vectors)]
    return {uid: centers for uid, centers in model.items() if len(centers) == 4}


def predict(centers, feat):
    if not centers or feat is None:
        return 0
    distances = sorted((sum((a-b)**2 for a,b in zip(center, feat)), cls)
                       for cls, center in centers.items())
    # A near tie should not override an independent board DTW prediction.
    if len(distances) < 2 or distances[0][0] >= .9 * distances[1][0]:
        return 0
    return distances[0][1]
