const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac, randomUUID, scryptSync } = require("node:crypto");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { createApp } = require("../server");
const { TaskStore } = require("../lib/store");
const { fixture, githubStub, specification } = require("./helpers");

const salt = Buffer.alloc(16, 1);
const password = "test-private-password";
const passwordHash = `${salt.toString("hex")}:${scryptSync(password, salt, 32).toString("hex")}`;

test("private workspace separates GitHub, cards, archives, sprints and events across restarts", async (t) => {
    const f = await fixture(t);
    f.config.auth = { username: "karina", password: "main-test-password", secret: "s".repeat(32), sofiaPasswordHash: passwordHash };
    f.config.github.sofiaInstallationId = "3";
    f.config.webhookSecret = "synthetic-webhook-secret";
    const sofiaGithub = githubStub();
    sofiaGithub.config = { ...sofiaGithub.config, installationId: "3", repositoryOwner: "Soniap06" };
    const privateRepo = { id: 303, owner: { login: "Soniap06" }, name: "private", full_name: "Soniap06/private", default_branch: "main", private: true };
    sofiaGithub.listRepositories = async () => [privateRepo, { ...privateRepo, id: 404, owner: { login: "other" }, full_name: "other/private" }];
    const apps = [];
    t.after(async () => {
        for (const app of apps.reverse()) if (app.server.listening) await app.close();
    });

    async function start(store) {
        const generate = async (_prompt, context) => context?.codeReview ? { comments: [] } : specification;
        const app = await createApp({ config: f.config, store, github: f.github, sofiaGithub, generate });
        apps.push(app);
        app.server.listen(0, "127.0.0.1");
        await once(app.server, "listening");
        return app;
    }

    let app = await start(f.store);
    function request(route, { method, cookie, body, extraHeaders } = {}) {
        return fetch(`http://127.0.0.1:${app.server.address().port}${route}`, {
            method,
            headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders },
            body: body && JSON.stringify(body)
        });
    }
    async function login(username, password) {
        const response = await request("/api/auth/login", { method: "POST", body: { username, password } });
        assert.equal(response.status, 200);
        return response.headers.get("set-cookie").split(";")[0];
    }
    assert.equal((await request("/api/auth/login", { method: "POST", body: { username: "Soniap06", password: "main-test-password" } })).status, 401);
    const karina = await login("karina", "main-test-password");
    const sofia = await login("Soniap06", password);
    const get = async (route, cookie) => {
        const response = await request(route, { cookie });
        assert.equal(response.status, 200);
        return response.json();
    };
    const change = (route, cookie, body, method = "POST") => request(route, { method, cookie, body });
    const checkedChange = async (route, cookie, body, status) => {
        const response = await change(route, cookie, body);
        const result = await response.json();
        assert.equal(response.status, status, JSON.stringify(result));
        return result;
    };
    assert.equal((await get("/api/auth/status", sofia)).privateWorkspace, true);
    assert.equal((await get("/api/profile", sofia)).id, "sofia");
    assert.match((await get("/api/status", sofia)).installationUrl, /\/3$/);
    assert.deepEqual((await get("/api/projects", sofia)).projects, []);
    assert.deepEqual((await get("/api/github/repositories", sofia)).repositories.map((repo) => repo.repositoryId), [303]);
    assert.deepEqual((await get("/api/github/repositories", karina)).repositories.map((repo) => repo.repositoryId), [101, 202]);
    assert.equal((await change("/api/projects", karina, { repositoryId: 303 })).status, 403);
    assert.equal((await change("/api/projects", sofia, { repositoryId: 101 })).status, 403);
    assert.equal((await request("/api/github/repositories/303/branches", { cookie: karina })).status, 403);
    assert.equal((await change("/api/github/repositories/resolve", karina, { url: "https://github.com/Soniap06/private" })).status, 403);

    const connected = await change("/api/projects", sofia, { repositoryId: 303, installationId: "2", workspaceId: "main" });
    assert.equal(connected.status, 200);
    const { project } = await connected.json();
    assert.equal(project.installationId, "3");
    assert.deepEqual((await get("/api/projects", karina)).projects.map(({ id }) => id), [f.project.id]);
    assert.deepEqual((await get("/api/projects", sofia)).projects.map(({ id }) => id), [project.id]);
    assert.equal((await change(`/api/projects/${project.id}`, karina, { archived: true }, "PATCH")).status, 404);
    assert.equal((await change("/api/employees/karina", sofia, { capacity: 99 }, "PATCH")).status, 403);

    const draftInput = { projectId: project.id, requestId: randomUUID(), title: "Личная карточка", useAi: false, assigneeId: "sofia" };
    assert.equal((await change("/api/tasks", karina, draftInput)).status, 404);
    const { task } = await (await change("/api/tasks", sofia, draftInput)).json();
    assert.equal((await request(`/api/tasks?projectId=${project.id}`, { cookie: karina })).status, 404);
    assert.equal((await request(`/api/tasks?projectId=${f.project.id}`, { cookie: sofia })).status, 404);
    for (const action of ["confirm", "clarify", "branch/retry", "column", "assignment-preview"]) {
        assert.equal((await change(`/api/tasks/${task.id}/${action}`, karina, { ...task, column: "done" })).status, 404);
    }
    assert.equal((await change(`/api/tasks/${task.id}`, karina, { title: "Чужая правка", expectedRevision: 0 }, "PATCH")).status, 404);
    assert.equal((await change("/api/ai/decompose", karina, { projectId: project.id, prompt: "Добавить поиск в проект" })).status, 404);
    assert.equal((await change(`/api/tasks/${task.id}/confirm`, sofia, task)).status, 200);
    assert.equal((await change(`/api/tasks/${task.id}`, sofia, { estimatedHours: 5, expectedRevision: 0 }, "PATCH")).status, 200);
    for (const [action, body] of [["column", { column: "review" }], ["pull-request/retry", {}]]) {
        assert.equal((await change(`/api/tasks/${task.id}/${action}`, karina, body)).status, 404);
    }
    const review = await change(`/api/tasks/${task.id}/column`, sofia, { column: "review" });
    assert.equal(review.status, 200);
    assert.equal((await review.json()).task.pullRequest.status, "created");
    assert.equal(f.github.pullRequestCreates, 0);
    assert.equal(sofiaGithub.pullRequestCreates, 1);
    assert.equal(f.github.creates, 0);
    assert.equal(sofiaGithub.creates, 1);
    const hoursForSofia = async (cookie) => (await get("/api/workloads", cookie)).workloads.find((row) => row.employeeId === "sofia").assignedHours;
    assert.equal(await hoursForSofia(karina), 0);
    assert.equal(await hoursForSofia(sofia), 5);

    const sprint = { id: randomUUID(), projectId: project.id, name: "Личный", taskIds: [task.id],
        startDate: "2026-12-01", endDate: "2026-12-07", availability: { sofia: 8 } };
    const primarySprint = { ...sprint, projectId: f.project.id, name: "Основной", taskIds: [], availability: { sofia: 20 } };
    await checkedChange("/api/sprints", karina, primarySprint, 201);
    assert.equal((await change("/api/sprints", karina, sprint)).status, 404);
    await checkedChange("/api/sprints", sofia, sprint, 201);
    const privateSprints = `/api/sprints?projectId=${project.id}`;
    assert.equal((await request(privateSprints, { cookie: karina })).status, 404);
    const plan = { projectId: project.id, sprintId: sprint.id, sprintRevision: 0,
        drafts: [{ title: "Тесты", description: "Проверить пустой список.", estimatedHours: 2 }],
        choices: { "draft-0": null } };
    const { version } = await checkedChange("/api/sprints/plan-preview", sofia, plan, 200);
    const savePlan = { ...plan, version, requestId: randomUUID() };
    assert.equal((await change("/api/sprints/plan", karina, savePlan)).status, 404);
    const { taskIds } = await checkedChange("/api/sprints/plan", sofia, savePlan, 201);
    assert.equal(taskIds.length, 1);
    assert.deepEqual((await checkedChange("/api/sprints/plan", sofia, savePlan, 200)).taskIds, taskIds);

    const cards = `/api/tasks?projectId=${project.id}`;
    assert.equal((await get(cards, sofia)).tasks.find(({ id }) => id === taskIds[0]).column, "backlog");
    const archiveRoute = `/api/tasks/${task.id}/archive`;
    const archive = { projectId: project.id, archived: true, expectedRevision: 1 };
    assert.equal((await change(archiveRoute, karina, archive)).status, 404);
    const archived = (await checkedChange(archiveRoute, sofia, archive, 200)).task;
    assert.ok(archived.archivedAt);
    assert.equal(await hoursForSofia(sofia), 0);
    assert.deepEqual((await get(cards + "&archived=true", sofia)).tasks.map(({ id }) => id), [task.id]);
    assert.equal((await checkedChange(archiveRoute, sofia, { ...archive, archived: false, expectedRevision: archived.editRevision }, 200)).task.column, "review");

    function webhook(event, payload) {
        const signature = createHmac("sha256", f.config.webhookSecret).update(JSON.stringify(payload)).digest("hex");
        return request("/api/webhooks/github", {
            method: "POST", body: payload, extraHeaders: { "X-GitHub-Event": event, "X-Hub-Signature-256": "sha256=" + signature }
        });
    }

    const payload = { repository: { id: 303 }, installation: { id: 3 }, ref: "refs/heads/main" };
    assert.equal((await webhook("push", { ...payload, installation: { id: 2 } })).status, 404);
    assert.equal((await webhook("push", { ...payload, installation: null })).status, 404);
    assert.equal((await webhook("push", payload)).status, 202);
    const eventsPath = `/api/events?projectId=${project.id}`;
    assert.equal((await request(eventsPath, { cookie: karina })).status, 404);
    assert.equal((await get(eventsPath, sofia)).length, 1);
    const prPayload = { ...payload, action: "opened", pull_request: { number: 1 } };
    assert.equal((await webhook("pull_request", prPayload)).status, 202);
    assert.equal((await webhook("pull_request", prPayload)).status, 200);
    for (let attempt = 0; attempt < 20 && !sofiaGithub.reviews.length; attempt++) await delay(10);
    assert.equal(sofiaGithub.reviews.length, 1);
    assert.equal(f.github.reviews.length, 0);

    await app.close();
    app = await start(await new TaskStore(f.dir).open());
    assert.deepEqual((await get(eventsPath, sofia)).map(({ event_type }) => event_type).sort(), ["code_review", "pull_request", "push"]);
    assert.deepEqual((await get(privateSprints, sofia)).sprints[0].taskIds, [...taskIds, task.id].sort());
    assert.equal((await get(cards, sofia)).tasks.find(({ id }) => id === task.id).review.state, "completed");
    assert.deepEqual((await get(`/api/sprints?projectId=${f.project.id}`, karina)).sprints,
        [{ ...primarySprint, revision: 0 }]);
    assert.equal(await hoursForSofia(karina), 0);
    await app.close();
    delete f.config.auth.sofiaPasswordHash;
    delete f.config.github.sofiaInstallationId;
    app = await start(await new TaskStore(f.dir).open());
    assert.equal((await request("/api/projects", { cookie: sofia })).status, 401);
    assert.equal((await webhook("push", payload)).status, 404);
    assert.equal((await request(eventsPath, { cookie: karina })).status, 404);
    assert.deepEqual((await get("/api/projects", karina)).projects.map(({ id }) => id), [f.project.id]);
});

test("second login requires a full primary login and a distinct installation", async (t) => {
    const f = await fixture(t);
    f.config.github.sofiaInstallationId = f.config.github.installationId;
    f.config.auth = { username: "karina", password: "test", secret: "s".repeat(32), sofiaPasswordHash: passwordHash };
    await assert.rejects(createApp({ config: f.config, store: f.store, github: f.github }), { code: "sofia_configuration" });
    f.config.github.sofiaInstallationId = "3";
    delete f.config.auth.password;
    await assert.rejects(createApp({ config: f.config, store: f.store, github: f.github }), { code: "sofia_configuration" });
});
