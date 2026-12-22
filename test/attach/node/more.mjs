const START = 0;
const add = (a, b) => a + b;
export function sum(list) {
  let t = START;
  for (const x of list) t = add(t, x);
  return t;
}
export default class Thing { go() { return add(1, 1); } }
