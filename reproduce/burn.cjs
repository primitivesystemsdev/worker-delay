// Spend two seconds in a deliberately synchronous loop on every start.
module.exports = function burn() {
  const until = performance.now() + 2000;
  let value = 0;
  while (performance.now() < until) value = (value + 1) % 100000;
  return value;
};
