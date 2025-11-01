// ===================== ASSOCIATIVE CACHE LRU (WB/WA) =====================
class AssociativeCache {
  constructor(config = {}) {
    this.name = config.name || "L1";
    this.sizeWords = config.sizeWords || 256;
    this.lineSizeWords = config.lineSizeWords || 4;
    this.associativity = config.associativity || 2;
    this.hitTime = config.hitTime || 1;
    this.missPenalty = config.missPenalty || 10; // Only used by last-level cache talking to memory
    this.nextLevel = config.nextLevel || null;

    const numLines = Math.max(1, Math.floor(this.sizeWords / this.lineSizeWords));
    this.numSets = Math.max(1, Math.floor(numLines / this.associativity));
    this.sets = Array.from({ length: this.numSets }, () =>
      new Array(this.associativity).fill(null).map(() => ({ valid:false, tag:null, dirty:false, data: new Array(this.lineSizeWords).fill(0), _blockAddrCached:null }))
    );
    this.lru = Array.from({ length: this.numSets }, () => Array.from({ length: this.associativity }, (_, i) => i));

    this.hits = 0; this.misses = 0;
  }

  _blockAddr(addrWord) { return Math.floor(addrWord / this.lineSizeWords); }
  _setIndex(blockAddr) { return blockAddr % this.numSets; }
  _tag(blockAddr) { return Math.floor(blockAddr / this.numSets); }

  _updateLRUOnAccess(setIndex, wayIndex) {
    const arr = this.lru[setIndex];
    const pos = arr.indexOf(wayIndex);
    if (pos !== -1) arr.splice(pos,1);
    arr.push(wayIndex);
  }

  _evictIfNeeded(setIndex, wayIndex) {
    const way = this.sets[setIndex][wayIndex];
    if (!way.valid || !way.dirty || !this.nextLevel) return;

    const evictedBlockAddr = way._blockAddrCached;
    const base = evictedBlockAddr * this.lineSizeWords;
    const isNextLevelCache = this.nextLevel instanceof AssociativeCache;

    for (let i = 0; i < this.lineSizeWords; i++) {
      if (isNextLevelCache) {
        this.nextLevel.write(base + i, way.data[i]);
      } else { // It's memory
        this.nextLevel.store(base + i, way.data[i]);
      }
    }
    way.dirty = false; // Clear dirty bit after writing back
  }

  _fillBlockAndGetLatency(blockAddr, isInstrFetch, programArray) {
    const setIndex = this._setIndex(blockAddr);
    const tag = this._tag(blockAddr);
    let wayIdx = this.sets[setIndex].findIndex(w => !w.valid);
    if (wayIdx === -1) {
      wayIdx = this.lru[setIndex][0]; // LRU way
      this._evictIfNeeded(setIndex, wayIdx);
    }

    const base = blockAddr * this.lineSizeWords;
    let missLatency = 0;
    const newBlockData = new Array(this.lineSizeWords).fill(0);

    if (this.nextLevel) {
      const isNextLevelCache = this.nextLevel instanceof AssociativeCache;
      if (isNextLevelCache) {
        for (let i = 0; i < this.lineSizeWords; i++) {
          const addr = base + i;
          const result = isInstrFetch ? this.nextLevel.readInstr(addr, programArray) : this.nextLevel.read(addr);
          newBlockData[i] = (isInstrFetch ? result.instr : result.value) || 0;
          if (i === 0) missLatency = result.latency;
        }
      } else { // Next level is the memory object
        missLatency = this.missPenalty;
        for (let i = 0; i < this.lineSizeWords; i++) {
          const addr = base + i;
          newBlockData[i] = (isInstrFetch ? programArray[addr] : this.nextLevel.load(addr)) || 0;
        }
      }
    } else {
        // Fallback for single cache (should not happen in hierarchy)
        missLatency = this.missPenalty;
        for (let i = 0; i < this.lineSizeWords; i++) {
            const addr = base + i;
            if(isInstrFetch) newBlockData[i] = programArray[addr] || 0;
        }
    }

    const way = this.sets[setIndex][wayIdx];
    way.valid = true; way.tag = tag; way.dirty = false; way._blockAddrCached = blockAddr;
    way.data = newBlockData;
    this._updateLRUOnAccess(setIndex, wayIdx);
    return this.hitTime + missLatency;
  }

  readInstr(addrWordIndex, programArray) {
    const blockAddr = this._blockAddr(addrWordIndex);
    const setIndex = this._setIndex(blockAddr);
    const tag = this._tag(blockAddr);
    const offset = addrWordIndex % this.lineSizeWords;

    for (let w = 0; w < this.associativity; w++) {
      const way = this.sets[setIndex][w];
      if (way.valid && way.tag === tag) {
        this.hits++;
        this._updateLRUOnAccess(setIndex, w);
        return { hit: true, latency: this.hitTime, instr: way.data[offset] };
      }
    }
    this.misses++;
    const totalLatency = this._fillBlockAndGetLatency(blockAddr, true, programArray);
    const way = this.sets[setIndex].find(w => w.valid && w.tag === tag);
    return { hit: false, latency: totalLatency, instr: way.data[offset] };
  }

  read(addrWordIndex) {
    const blockAddr = this._blockAddr(addrWordIndex);
    const setIndex = this._setIndex(blockAddr);
    const tag = this._tag(blockAddr);
    const offset = addrWordIndex % this.lineSizeWords;

    for (let w = 0; w < this.associativity; w++) {
      const way = this.sets[setIndex][w];
      if (way.valid && way.tag === tag) {
        this.hits++;
        this._updateLRUOnAccess(setIndex, w);
        return { hit: true, latency: this.hitTime, value: way.data[offset] };
      }
    }
    this.misses++;
    const totalLatency = this._fillBlockAndGetLatency(blockAddr, false, null);
    const way = this.sets[setIndex].find(w => w.valid && w.tag === tag);
    return { hit: false, latency: totalLatency, value: way.data[offset] };
  }

  write(addrWordIndex, value) {
    const blockAddr = this._blockAddr(addrWordIndex);
    const setIndex = this._setIndex(blockAddr);
    const tag = this._tag(blockAddr);
    const offset = addrWordIndex % this.lineSizeWords;

    for (let w = 0; w < this.associativity; w++) {
      const way = this.sets[setIndex][w];
      if (way.valid && way.tag === tag) {
        way.data[offset] = value;
        way.dirty = true;
        this.hits++;
        this._updateLRUOnAccess(setIndex, w);
        return { hit: true, latency: this.hitTime };
      }
    }
    this.misses++;
    const totalLatency = this._fillBlockAndGetLatency(blockAddr, false, null);
    const way = this.sets[setIndex].find(w => w.valid && w.tag === tag);
    way.data[offset] = value;
    way.dirty = true;
    return { hit: false, latency: totalLatency };
  }

  stats() {
    const total = this.hits + this.misses;
    return { name: this.name, hits: this.hits, misses: this.misses, hitRate: total > 0 ? (this.hits / total) : 1.0 };
  }
}
