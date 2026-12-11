const assert = require("node:assert/strict");
const { test } = require("node:test");
const average = require("./average.cjs");
const { cases } = require("./average.cases.json");

for (const { name, values, expected } of cases) {
    test(name, () => assert.equal(average(values), expected));
}
