const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { createApp } = require("../server");
const { GitHubClient } = require("../lib/github");
const { selectedFiles, demoDir, demoRepositoryDir, runTestProposal } = require("../lib/test-proposal");
const { fixture, sha } = require("./helpers");

const passed = { cases: [
    { name: "Среднее двух чисел", values: [2, 4], expected: 3 },
    { name: "Пустой массив", values: [], expected: 0 }
] };
const failed = { cases: [{ name: "Неверное ожидание", values: [2, 4], expected: 2 }] };

test("a Tests card previews pinned files and applies only confirmed passing tests on its generated branch", async (t) => {
    const f = await fixture(t);
    const draft = await f.service.create({
        requestId: randomUUID(), projectId: f.project.id, title: "Тесты для среднего",
        type: "tests", readableBranch: true, useAi: false
    });
    const task = await f.service.confirm(draft.id, {
        title: draft.title, description: draft.description, draftRevision: draft.draftRevision, branchSlug: "test-average"
    });
    const { branch } = task;
    assert.equal(branch, `test/test-average-${task.id.slice(0, 8)}`);
    const source = await readFile(path.join(demoDir, "average.cjs"), "utf8");
    const baseline = await readFile(path.join(demoDir, "average.cases.json"), "utf8");
    const checker = await readFile(path.join(demoDir, "check.cjs"), "utf8");
    let remoteChecker = checker;
    let response = passed;
    let head = sha;
    let writes = 0;
    let generated = 0;
    let commitContent;
    let commitMessage;
    let loseResponse = false;
    const forRepository = f.github.forRepository.bind(f.github);
    f.github.forRepository = (project) => ({
        ...forRepository(project),
        async getRef(ref) { assert.equal(ref, branch); return head; },
        async readFilesAtCommit(directory, files, ref) {
            assert.equal(ref, head);
            assert.equal(directory, demoRepositoryDir);
            if (files.length === 1) {
                assert.deepEqual(files, ["average.cases.json"]);
                return [commitContent || baseline];
            }
            assert.deepEqual(files, ["average.cjs", "average.cases.json", "check.cjs"]);
            return [source, commitContent || baseline, remoteChecker];
        },
        async commitFileOnBranch(input) {
            assert.equal(input.parent, sha);
            assert.equal(input.branch, branch);
            assert.equal(input.path, selectedFiles[1]);
            assert.deepEqual(JSON.parse(input.content), passed);
            writes++;
            head = "b".repeat(40);
            commitContent = input.content;
            commitMessage = input.message;
            if (loseResponse) throw new Error("Response lost");
            return head;
        },
        async isTestProposalCommit(ref, parent, message) {
            return ref === "b".repeat(40) && parent === sha && message === commitMessage;
        }
    });
    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate: async (_, context) => {
        generated++;
        assert.deepEqual(context.testProposal.source, { path: selectedFiles[0], code: source });
        return response;
    } });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(() => app.close());
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const post = (operation, body, requestOrigin = origin) => fetch(`${origin}/api/tasks/${task.id}/test-assistant/${operation}`, {
        method: "POST", headers: { "Content-Type": "application/json", Origin: requestOrigin },
        body: JSON.stringify({ projectId: task.projectId, ...body })
    });
    const preview = (files = selectedFiles) => post("preview", { files });
    const decide = (id, action) => post("decide", { id, action });
    const current = async () => (await (await fetch(`${origin}/api/tasks/${task.id}/test-assistant/proposal?projectId=${task.projectId}`)).json()).proposal;

    assert.equal((await post("preview", { files: selectedFiles }, "https://foreign.example")).status, 403);
    assert.equal((await post("preview", { files: selectedFiles, projectId: "foreign" })).status, 404);
    assert.equal((await preview([selectedFiles[0], "../other.cjs"])).status, 400);
    remoteChecker = "// Changed test runner";
    const changedChecker = await preview();
    assert.equal(changedChecker.status, 409);
    assert.equal((await changedChecker.json()).error.code, "test_source");
    remoteChecker = checker;
    assert.equal(generated, 0);
    response = { ...passed, path: "../other.cjs" };
    assert.equal((await preview()).status, 502);
    response = failed;
    const broken = await (await preview()).json();
    assert.equal(broken.check.status, "failed");
    assert.match(broken.check.output, /Неверное ожидание/u);
    assert.equal((await decide(broken.id, "apply")).status, 409);

    response = passed;
    const rejected = await (await preview()).json();
    assert.deepEqual(await current(), rejected);
    assert.equal(rejected.head, sha);
    assert.equal(rejected.check.status, "passed");
    assert.match(rejected.diff, /^--- a\/examples\/ai-test-demo\/average\.cases\.json\n\+\+\+ b\//u);
    assert.equal(writes, 0);
    assert.deepEqual(await (await decide(rejected.id, "discard")).json(), { discarded: true });
    assert.equal(await current(), null);
    assert.equal((await decide(rejected.id, "apply")).status, 409);
    assert.equal(writes, 0);

    const pending = await (await preview()).json();
    head = "c".repeat(40);
    const stale = await decide(pending.id, "apply");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error.code, "test_branch_changed");
    assert.equal(await current(), null);
    assert.equal(writes, 0);

    head = sha;
    const toApply = await (await preview()).json();
    loseResponse = true;
    const lost = await decide(toApply.id, "apply");
    assert.equal(lost.status, 409);
    assert.equal((await lost.json()).error.code, "test_commit_unknown");
    assert.equal((await current()).applyUncertain, true);
    const discardAfterWrite = await decide(toApply.id, "discard");
    assert.equal(discardAfterWrite.status, 409);
    assert.equal((await discardAfterWrite.json()).error.code, "test_commit_unknown");
    assert.equal((await preview()).status, 409);
    const confirmed = await (await decide(toApply.id, "apply")).json();
    assert.deepEqual(confirmed, { commit: { oid: head, url: `https://github.com/${f.project.fullName}/commit/${head}` } });
    assert.deepEqual(await (await decide(toApply.id, "apply")).json(), confirmed);
    assert.deepEqual((await current()).commit, confirmed.commit);
    assert.equal(writes, 1);
    assert.deepEqual(f.store.list(), [task]);
});

test("GitHub reads only ordinary blobs in the exact commit tree for the test proposal", async () => {
    const [root, examples, demo, cases] = ["b", "c", "d", "e"].map((char) => char.repeat(40));
    const calls = [];
    let mode = "120000";
    let hasRunner = false;
    const tree = (oid, entries) => ({ sha: oid, truncated: false, tree: entries });
    const subdir = (name, oid) => ({ path: name, mode: "040000", type: "tree", sha: oid });
    const github = new GitHubClient({ owner: "example", repo: "test" }, {
        fetchFn: async (url) => {
            const route = new URL(url).pathname.replace("/repos/example/test", "");
            calls.push(route);
            const entries = [{ path: "average.cases.json", mode, type: "blob", sha: cases, size: 2 }];
            if (hasRunner) entries.push({ ...entries[0], path: "check.cjs" });
            const responses = {
                [`/git/commits/${sha}`]: { sha, tree: { sha: root } },
                [`/git/trees/${root}`]: tree(root, [subdir("examples", examples)]),
                [`/git/trees/${examples}`]: tree(examples, [subdir("ai-test-demo", demo)]),
                [`/git/trees/${demo}`]: tree(demo, entries),
                [`/git/blobs/${cases}`]: { sha: cases, encoding: "base64", content: "e30=" }
            };
            assert.ok(responses[route]);
            return Response.json(responses[route]);
        }
    });
    github.installationToken = async (scope) => { assert.equal(scope, "read"); return "fake-token"; };
    await assert.rejects(github.readFilesAtCommit(demoRepositoryDir, ["average.cases.json"], sha), { code: "test_file" });
    mode = "100644";
    await assert.rejects(github.readFilesAtCommit(demoRepositoryDir, ["average.cases.json", "check.cjs"], sha), { code: "test_files_missing" });
    assert.equal(calls.some((route) => route.includes("/blobs/")), false);
    hasRunner = true;
    assert.deepEqual(await github.readFilesAtCommit(demoRepositoryDir, ["average.cases.json", "check.cjs"], sha), ["{}", "{}"]);
});

test("test runner reports timeout without waiting indefinitely", async () => {
    const result = await runTestProposal(JSON.stringify(passed), 1);
    assert.equal(result.status, "timeout");
});

test("GitHub test commit writes exactly one file and requires the verified branch HEAD", async () => {
    const next = "b".repeat(40);
    const github = new GitHubClient({ owner: "example", repo: "test" }, {
        fetchFn: async (url, request) => {
            assert.equal(url, "https://api.github.com/graphql");
            assert.equal(request.method, "POST");
            const { variables: { input } } = JSON.parse(request.body);
            assert.deepEqual(input.branch, { repositoryNameWithOwner: "example/test", branchName: "chore/test-average" });
            assert.equal(input.expectedHeadOid, sha);
            assert.deepEqual(input.fileChanges, { additions: [{ path: selectedFiles[1], contents: Buffer.from("sample").toString("base64") }] });
            return Response.json({ data: { createCommitOnBranch: { commit: { oid: next } } } });
        }
    });
    github.installationToken = async () => "fake-token";
    assert.equal(await github.commitFileOnBranch({ branch: "chore/test-average", parent: sha, path: selectedFiles[1], content: "sample", message: "Tests" }), next);
});
