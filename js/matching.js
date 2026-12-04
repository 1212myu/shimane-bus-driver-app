// バス停マッチングロジック
const Matching = {
  passedStopIndex: -1,
  passedStops: [],
  currentTrip: null,
  prevLat: null,
  prevLon: null,

  startDetected: false,

  // 次のバス停に「いちばん近づいたときの距離」。次のバス停が変わるたびに取り直す。
  // 飛ばし補正（スキップ補正）を、次のバス停から離れ始めたときだけに限るために使う。
  nextMinDist: Infinity,

  reset(trip) {
    this.currentTrip = trip;
    this.passedStopIndex = -1;
    this.passedStops = [];
    this.prevLat = null;
    this.prevLon = null;
    this.startDetected = false;
    this.nextMinDist = Infinity;
  },

  // 途中始動対応: 初回GPS取得時に最寄りのバス停を検出し、
  // それ以前のバス停を通過済みにする
  detectStartPosition(lat, lon) {
    if (this.startDetected) return;
    this.startDetected = true;

    const stops = this.currentTrip.stop_times;
    let minDist = Infinity;
    let nearestIdx = 0;

    for (let i = 0; i < stops.length; i++) {
      const stopData = GTFS.getStop(stops[i].stop_id);
      if (!stopData) continue;
      const dist = this.haversine(lat, lon, stopData.lat, stopData.lon);
      if (dist < minDist) {
        minDist = dist;
        nearestIdx = i;
      }
    }

    // 最寄りバス停の手前まで通過済みにする（最寄り自体は未通過）
    if (nearestIdx > 0) {
      this.passedStopIndex = nearestIdx - 1;
    }
  },

  // Haversine距離計算（メートル）
  haversine(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const p1 = lat1 * Math.PI / 180;
    const p2 = lat2 * Math.PI / 180;
    const dp = (lat2 - lat1) * Math.PI / 180;
    const dl = (lon2 - lon1) * Math.PI / 180;

    const a = Math.sin(dp / 2) * Math.sin(dp / 2) +
              Math.cos(p1) * Math.cos(p2) *
              Math.sin(dl / 2) * Math.sin(dl / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return R * c;
  },

  // バス停に近づいているか判定（前回GPS位置との比較）
  isApproaching(lat, lon, stopLat, stopLon) {
    if (this.prevLat === null) return true; // 初回は許可
    const prevDist = this.haversine(this.prevLat, this.prevLon, stopLat, stopLon);
    const currDist = this.haversine(lat, lon, stopLat, stopLon);
    return currDist < prevDist;
  },

  // 時刻ガード: 予定時刻より早すぎる場合は通過判定しない
  // 佐波（114_01）は回転場のため1分、それ以外は5分
  isTooEarlyForStop(stop) {
    const now = new Date();
    const scheduledTime = this.parseTime(stop.departure);
    const guardMinutes = (stop.stop_id === '114_01') ? 1 : 5;
    return (scheduledTime.getTime() - now.getTime()) > guardMinutes * 60 * 1000;
  },

  // GPS位置から進行状況を更新
  updateProgress(lat, lon, accuracy) {
    if (!this.currentTrip) return null;

    // 初回GPS取得時に途中始動を検出
    this.detectStartPosition(lat, lon);

    // D) GPS精度100mより悪い場合は通過判定しない
    if (accuracy > 100) {
      this.prevLat = lat;
      this.prevLon = lon;
      return this.getState(lat, lon);
    }

    const stops = this.currentTrip.stop_times;
    const now = new Date();

    // 次のバス停（未通過の最初のバス停）
    const nextIdx = this.passedStopIndex + 1;
    if (nextIdx >= stops.length) {
      return { status: 'complete' };
    }

    const nextStop = stops[nextIdx];
    const stopData = GTFS.getStop(nextStop.stop_id);
    if (!stopData) return null;

    const distance = this.haversine(lat, lon, stopData.lat, stopData.lon);

    // 次のバス停にいちばん近づいた距離を覚えておく
    if (distance < this.nextMinDist) this.nextMinDist = distance;

    // B) スキップ補正は次の2停までに限定
    const skipLimit = Math.min(nextIdx + 3, stops.length);
    for (let i = nextIdx + 1; i < skipLimit; i++) {
      const futureStop = GTFS.getStop(stops[i].stop_id);
      if (!futureStop) continue;
      const futureDist = this.haversine(lat, lon, futureStop.lat, futureStop.lon);
      // E) 次のバス停にまだ向かっている間は、先のバス停で飛ばさない。
      //    行って戻る道（例: マリンゲート前 → 北垣の交差点 → 垣の内 → 北垣）では、
      //    行きに「先のバス停」（北垣）のすぐ横を通る。ここで飛ばすと、
      //    まだ行っていない垣の内が通過済みになってしまう。
      //    次のバス停からはっきり離れた（いちばん近づいた距離より 150m 以上遠くなった）
      //    ときだけ、「通り過ぎたのに拾えなかった」とみなして飛ばす。
      //    150m は GPS のぶれ（精度100mまで使う）で誤って飛ばさないための幅。
      //    バス停どうしが近いところは、その間隔の半分にする。
      const gap = this.haversine(stopData.lat, stopData.lon, futureStop.lat, futureStop.lon);
      const margin = Math.min(150, gap / 2);
      const leavingNext = distance > this.nextMinDist + margin;
      // A) 時刻ガード + C) 接近判定もスキップ補正に適用
      if (futureDist <= 100
          && leavingNext
          && !this.isTooEarlyForStop(stops[i])
          && this.isApproaching(lat, lon, futureStop.lat, futureStop.lon)) {
        for (let j = nextIdx; j <= i; j++) {
          this.markPassed(j, now);
        }
        this.prevLat = lat;
        this.prevLon = lon;
        if (i + 1 >= stops.length) {
          return { status: 'complete' };
        }
        return this.getState(lat, lon);
      }
    }

    // 次のバス停の半径150m以内に入ったら通過と判定
    if (distance <= 150) {
      // A) 時刻ガード: 予定時刻5分以上前は無視
      if (this.isTooEarlyForStop(nextStop)) {
        this.prevLat = lat;
        this.prevLon = lon;
        return this.getState(lat, lon);
      }

      // C) バス停に近づいている場合のみ判定
      if (!this.isApproaching(lat, lon, stopData.lat, stopData.lon)) {
        this.prevLat = lat;
        this.prevLon = lon;
        return this.getState(lat, lon);
      }

      const scheduledTime = this.parseTime(nextStop.departure);
      const diffMs = now.getTime() - scheduledTime.getTime();

      // 早発チェック（30秒以上早い場合）
      if (diffMs < -30000) {
        this.prevLat = lat;
        this.prevLon = lon;
        return {
          status: 'early_warning',
          stop: nextStop,
          distance: distance,
          scheduledTime: nextStop.departure,
          diffMs: diffMs
        };
      }

      this.markPassed(nextIdx, now);
      this.prevLat = lat;
      this.prevLon = lon;

      if (nextIdx + 1 >= stops.length) {
        return { status: 'complete' };
      }
    }

    this.prevLat = lat;
    this.prevLon = lon;
    return this.getState(lat, lon);
  },

  markPassed(idx, time) {
    if (idx <= this.passedStopIndex) return;
    const stop = this.currentTrip.stop_times[idx];
    const scheduled = this.parseTime(stop.departure);
    const diff = (time.getTime() - scheduled.getTime()) / 1000;

    this.passedStops.push({
      name: stop.name,
      scheduled: stop.departure,
      actual: this.formatTime(time),
      delaySec: diff
    });
    this.passedStopIndex = idx;
    this.nextMinDist = Infinity; // 次のバス停が変わったので取り直す
  },

  getState(lat, lon) {
    const stops = this.currentTrip.stop_times;
    const nextIdx = this.passedStopIndex + 1;
    if (nextIdx >= stops.length) {
      return { status: 'complete' };
    }

    const nextStop = stops[nextIdx];
    const stopData = GTFS.getStop(nextStop.stop_id);
    const distance = stopData ? this.haversine(lat, lon, stopData.lat, stopData.lon) : null;

    // 後続バス停（最大3つ）
    const upcoming = [];
    for (let i = nextIdx + 1; i < Math.min(nextIdx + 4, stops.length); i++) {
      upcoming.push(stops[i]);
    }

    // 遅延計算
    const delay = this.calculateDelay(nextStop, distance);

    return {
      status: 'driving',
      nextStop: nextStop,
      distance: distance,
      upcoming: upcoming,
      passed: [...this.passedStops].reverse(),
      delay: delay
    };
  },

  calculateDelay(nextStop, distance) {
    const now = new Date();
    const scheduledTime = this.parseTime(nextStop.departure);

    // 到着予測: 残り距離 / 平均速度（30km/h = 500m/min）
    let estimatedDelaySec;
    if (distance !== null && distance > 150) {
      const travelTimeSec = (distance / 500) * 60;
      const estimatedArrival = new Date(now.getTime() + travelTimeSec * 1000);
      estimatedDelaySec = (estimatedArrival.getTime() - scheduledTime.getTime()) / 1000;
    } else {
      estimatedDelaySec = (now.getTime() - scheduledTime.getTime()) / 1000;
    }

    if (estimatedDelaySec < -60) {
      return { status: 'early', color: 'status-early', delaySec: estimatedDelaySec };
    } else if (estimatedDelaySec <= 60) {
      return { status: 'on_time', color: 'status-on-time', delaySec: estimatedDelaySec };
    } else if (estimatedDelaySec <= 300) {
      return { status: 'slight_delay', color: 'status-slight-delay', delaySec: estimatedDelaySec };
    } else if (estimatedDelaySec <= 600) {
      return { status: 'delay', color: 'status-delay', delaySec: estimatedDelaySec };
    } else {
      return { status: 'heavy_delay', color: 'status-heavy-delay', delaySec: estimatedDelaySec };
    }
  },

  parseTime(timeStr) {
    const [h, m] = timeStr.split(':').map(Number);
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0);
  },

  formatTime(date) {
    const h = String(date.getHours()).padStart(2, '0');
    const m = String(date.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }
};
