// Value types.
//
// Scalars are the strings 'int' | 'float' | 'bool' | 'str'. A struct type is
// its declaration symbol: { kind: 'struct', name, fields: [{ name, type }] }.
//
// SIMD vectors are the strings 'f32x4' | 'i32x4' | 'boolx4' | 'f64x2' |
// 'boolx2': lanes in one 128-bit wasm value (v128). A vector is a single
// leaf, like a scalar. Lanes of an f32x4 are 32-bit floats; reading one gives
// a (64-bit) float. boolx4 and boolx2 are the masks vector comparisons
// produce: each lane is all ones (true) or all zeros (false).
//
// Structs are flattened: a value of struct type is just its scalar "leaves" in
// field order. A Vec3 local is three wasm locals, a Vec3 parameter is three
// wasm parameters, and a function returning a Vec3 returns three values.
//
// An enum is { kind: 'enum', name, variants: [{ name, tag, fields }] }. Its
// leaves are a tag (int: which variant) followed by "slots" that the
// variants share: each slot has one type, and a variant puts its fields'
// leaves into slots of their types, in order. Slots a variant doesn't use
// hold zero, so comparing two enum values leaf by leaf is the same as
// comparing their variants and fields.

export const isStruct = (t) => typeof t === 'object' && t !== null && t.kind === 'struct';
/** A tuple, (int, float): a struct with no name, whose fields are 0, 1, ... */
export const isTuple = (t) => isStruct(t) && !!t.tuple;
export const isEnum = (t) => typeof t === 'object' && t !== null && t.kind === 'enum';
export const isSlice = (t) => typeof t === 'object' && t !== null && t.kind === 'slice';
/** Structs, enums and slices: values made of several leaves. */
export const isAggregate = (t) => isStruct(t) || isEnum(t) || isSlice(t);

/**
 * A function value's type is its signature, written out: 'fn(int, int) -> bool'
 * or 'fn(Vec2)'. As a value it is one i32, the function's index in the
 * module's table, so it's a scalar like int; the checker keeps what the name
 * stands for (see Checker.fnSigs).
 */
export const isFnType = (t) => typeof t === 'string' && t.startsWith('fn(');
export const fnTypeName = (params, ret) => `fn(${params.join(', ')})${ret === 'void' ? '' : ` -> ${ret}`}`;

// One slice type per element type, so that === compares them.
const sliceTypes = { objects: new WeakMap(), names: new Map() };

/**
 * The slice type [elem]: a view of part of an array. Arrays never move or
 * go away (they are all global), so a slice is just the address of its
 * first element and a length: two int leaves, like a small struct.
 */
export function sliceOf(elem) {
  const cache = typeof elem === 'object' ? sliceTypes.objects : sliceTypes.names;
  let s = cache.get(elem);
  if (!s) {
    s = {
      kind: 'slice',
      elem,
      name: `[${String(elem)}]`,
      leafTypes: ['int', 'int'],
      leafPaths: ['ptr', 'len'],
      leafOffsets: [0, 4],
      size: 8,
      align: 4,
      toString() {
        return this.name;
      },
    };
    cache.set(elem, s);
  }
  return s;
}

/** True for a slice, or a struct or enum with a slice somewhere inside. */
export function holdsSlice(t, seen = new Set()) {
  if (isSlice(t)) return true;
  if (seen.has(t)) return false;
  seen.add(t);
  if (isStruct(t)) return t.fields.some((f) => holdsSlice(f.type, seen));
  if (isEnum(t)) return t.variants.some((v) => v.fields.some((f) => holdsSlice(f.type, seen)));
  return false;
}

// lane: the Kiln type of one lane; n: how many; shape: the wasm instruction
// family that works on it; mask: what comparing two of them gives.
const VECTOR_INFO = {
  f32x4: { lane: 'float', n: 4, shape: 'f32x4', mask: 'boolx4' },
  i32x4: { lane: 'int', n: 4, shape: 'i32x4', mask: 'boolx4' },
  boolx4: { lane: 'bool', n: 4, shape: 'i32x4', mask: 'boolx4' },
  f64x2: { lane: 'float', n: 2, shape: 'f64x2', mask: 'boolx2' },
  boolx2: { lane: 'bool', n: 2, shape: 'i64x2', mask: 'boolx2' },
};
export const VECTORS = Object.keys(VECTOR_INFO);
export const isVector = (t) => typeof t === 'string' && Object.hasOwn(VECTOR_INFO, t);
export const isMask = (t) => t === 'boolx4' || t === 'boolx2';
export const LANE_NAMES = ['x', 'y', 'z', 'w'];

/** The scalar type of one lane: f32x4 and f64x2 -> float, i32x4 -> int, masks -> bool. */
export const laneType = (v) => VECTOR_INFO[v].lane;
export const laneCount = (v) => VECTOR_INFO[v].n;
export const laneNames = (v) => LANE_NAMES.slice(0, laneCount(v));
/** The wasm lane interpretation: f32x4, i32x4, f64x2 or i64x2 (for boolx2). */
export const shapeOf = (v) => VECTOR_INFO[v].shape;
/** What a comparison of two `v`s gives: boolx4 or boolx2. */
export const maskOf = (v) => VECTOR_INFO[v].mask;

/** The vector with `n` lanes of type `t` (float with 4 lanes -> f32x4), or null. */
export const vectorOf = (t, n = 4) => VECTORS.find((v) => VECTOR_INFO[v].lane === t && VECTOR_INFO[v].n === n) ?? null;

export const scalarSize = (t) => (t === 'float' ? 8 : isVector(t) ? 16 : 4);

/** True for an enum, or a struct with an enum somewhere among its fields. */
export const holdsEnum = (t) => isEnum(t) || (isStruct(t) && t.fields.some((f) => holdsEnum(f.type)));

export function leafTypes(t) {
  if (isAggregate(t)) return t.leafTypes;
  return t === 'void' ? [] : [t];
}

export function leafPaths(t) {
  return isAggregate(t) ? t.leafPaths : [''];
}

export const leafCount = (t) => leafTypes(t).length;

export function sizeOf(t) {
  return isAggregate(t) ? t.size : scalarSize(t);
}

export function alignOf(t) {
  return isAggregate(t) ? t.align : scalarSize(t);
}

/**
 * The type every leaf of a struct shares, if it supports arithmetic: 'float',
 * 'int', 'f32x4', 'i32x4' or 'f64x2'. Null for mixed structs (component-wise math
 * isn't defined for them), and for structs holding an enum, even one whose
 * leaves are all ints: adding enum tags would make values of no variant.
 */
export function numericKind(t) {
  // tuples have no arithmetic: (1, 2) + (3, 4) is more likely a mistake than a vector
  if (!isStruct(t) || t.tuple || holdsEnum(t) || holdsSlice(t)) return null;
  const ls = t.leafTypes;
  for (const k of ['float', 'int', 'f32x4', 'i32x4', 'f64x2']) if (ls.every((l) => l === k)) return k;
  return null;
}

/** Compute leaves and the in-memory layout of a struct whose field types are resolved. */
export function layoutStruct(s) {
  s.leafTypes = [];
  s.leafPaths = [];
  s.leafOffsets = [];
  s.fieldLeaf = [];
  s.fieldOffset = [];
  let off = 0;
  let align = 4;
  for (const f of s.fields) {
    const a = alignOf(f.type);
    off = Math.ceil(off / a) * a;
    s.fieldLeaf.push(s.leafTypes.length);
    s.fieldOffset.push(off);
    if (isAggregate(f.type)) {
      s.leafTypes.push(...f.type.leafTypes);
      s.leafPaths.push(...f.type.leafPaths.map((p) => `${f.name}.${p}`));
      s.leafOffsets.push(...f.type.leafOffsets.map((o) => off + o));
    } else {
      s.leafTypes.push(f.type);
      s.leafPaths.push(f.name);
      s.leafOffsets.push(off);
    }
    off += sizeOf(f.type);
    align = Math.max(align, a);
  }
  s.align = align;
  s.size = Math.ceil(off / align) * align;
}

/**
 * Lay out an enum whose variants' field types are resolved. Leaf 0 is the
 * tag. Each variant takes, for every leaf of its fields in order, the first
 * slot of that leaf's type after the one it took last, adding a slot at the
 * end when there is none. So a variant's leaves are always in increasing
 * slot order, and different variants share slots.
 *
 * Sets, on each variant: fieldLeaves[f] = the enum leaves that hold field f.
 */
export function layoutEnum(E) {
  const slots = ['int'];
  const users = [[]];
  E.variants.forEach((v, tag) => {
    v.tag = tag;
    v.fieldLeaves = [];
    let pos = 0;
    for (const f of v.fields) {
      const idx = [];
      leafTypes(f.type).forEach((t, j) => {
        let s = slots.findIndex((st, i) => i > pos && st === t);
        if (s < 0) {
          s = slots.length;
          slots.push(t);
          users.push([]);
        }
        const path = leafPaths(f.type)[j];
        const name = path ? `${f.name}.${path}` : f.name;
        if (!users[s].includes(name)) users[s].push(name);
        idx.push(s);
        pos = s;
      });
      v.fieldLeaves.push(idx);
    }
  });
  E.leafTypes = slots;
  // Name a slot after the fields that use it: center.x/min.x
  E.leafPaths = users.map((ns, i) => (i === 0 ? 'tag' : ns.length <= 3 ? ns.join('/') : `${ns.slice(0, 2).join('/')}/+${ns.length - 2}`));
  E.leafOffsets = [];
  let off = 0;
  let align = 4;
  for (const t of slots) {
    const a = scalarSize(t);
    off = Math.ceil(off / a) * a;
    E.leafOffsets.push(off);
    off += a;
    align = Math.max(align, a);
  }
  E.align = align;
  E.size = Math.ceil(off / align) * align;
}

/** True when an enum's variants carry no fields (it is just a tag, and can be cast to int). */
export const isPlainEnum = (E) => isEnum(E) && E.leafTypes.length === 1;
