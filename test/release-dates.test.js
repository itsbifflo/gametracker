import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

// Exercise every release-date formatting expression under an Americas time zone,
// including the January 1 boundary that otherwise changes the displayed year.
test('all IGDB release displays preserve the UTC calendar date and year', t => {
    const previousTZ = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    t.after(() => {
        if (previousTZ === undefined) delete process.env.TZ;
        else process.env.TZ = previousTZ;
    });
    const timestamp = Date.UTC(2030, 0, 1) / 1000;
    assert.equal(new Date(timestamp * 1000).getFullYear(), 2029);
    let count = 0;
    for (const file of ['details', 'tracked-games', 'swipe']) {
        const source = readFileSync(new URL(`../js/${file}.js`, import.meta.url), 'utf8');
        const expressions = [...source.matchAll(/new Date\((game|d)\.first_release_date \* 1000\)\s*\.toLocaleDateString\(undefined, (\{[^}]+\})\)/g)];
        assert.equal(expressions.length, 2, file);
        for (const [expression, , options] of expressions) {
            const yearOnly = options.includes("year: 'numeric'");
            const expected = new Date(timestamp * 1000).toLocaleDateString(undefined,
                yearOnly ? { year: 'numeric', timeZone: 'UTC' } : { dateStyle: 'medium', timeZone: 'UTC' });
            assert.equal(vm.runInNewContext(expression, {
                game: { first_release_date: timestamp },
                d: { first_release_date: timestamp }
            }), expected, `${file}: ${expression}`);
            count++;
        }
    }
    assert.equal(count, 6);
});
