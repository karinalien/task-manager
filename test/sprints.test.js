const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createApp } = require("../server");
const { TaskStore } = require("../lib/store");
const { ProjectService } = require("../lib/projects");
const { SprintService } = require("../lib/sprints");
const { fixture } = require("./helpers");

test("sprints persist by project, save separate participant hours and reject invalid or stale edits", async (t) => {
    const f = await fixture(t);
    const other = await f.projects.connect({ repositoryId: 202 });
    const ownCard = await f.store.put({ id: randomUUID(), requestId: randomUUID(), projectId: f.project.id });
    const foreignCard = await f.store.put({ id: randomUUID(), requestId: randomUUID(), projectId: other.id });
    f.config.auth = { username: "team", password: "test-password", secret: "s".repeat(32) };
    f.github.listRepositories = async () => assert.fail("Sprint called GitHub");
    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate: () => assert.fail("Sprint called LLM") });

    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(async () => { if (app.server.listening) await app.close(); });
    const origin = "http://127.0.0.1:" + app.server.address().port;
    let session;
    const request = (path, options = {}) => fetch(origin + path, {
        method: options.method,
        headers: {
            "Content-Type": "application/json",
            ...(session ? { Cookie: session } : {}),
            ...(options.origin ? { Origin: options.origin } : {})
        },
        body: options.body && JSON.stringify(options.body)
    });
    const sprintPath = "/api/sprints";
    const list = (projectId) => request(sprintPath + "?projectId=" + projectId);
    const createSprint = (body, origin) => request(sprintPath, { method: "POST", body, origin });
    const input = {
        id: randomUUID(), projectId: f.project.id, name: "  Первый спринт  ",
        startDate: "2028-02-29", endDate: "2028-02-29", taskIds: [ownCard.id],
        availability: { karina: 6.5, sofia: 0 }
    };
    assert.equal((await list(f.project.id)).status, 401);
    const login = await request("/api/auth/login", { method: "POST", body: { username: "team", password: "test-password" } });
    assert.equal(login.status, 200);
    session = login.headers.get("set-cookie").split(";")[0];
    const employeeCapacity = async () => (await (await request("/api/employees/karina")).json()).capacity;
    const capacityBefore = await employeeCapacity();
    assert.deepEqual(await (await list(f.project.id)).json(), { sprints: [] });
    assert.equal((await createSprint(input, "https://elsewhere.example")).status, 403);
    assert.equal((await createSprint({ ...input, projectId: randomUUID() })).status, 404);
    for (const invalid of [
        { startDate: "2027-02-29" },
        { endDate: "2028-02-28" },
        { endDate: "2028-2-29" },
        { name: " " },
        { taskIds: [foreignCard.id] },
        { taskIds: [ownCard.id, ownCard.id] },
        { availability: [] },
        { availability: { karina: -1 } },
        { availability: { karina: 2.25 } },
        { availability: { karina: "8" } },
        { availability: { karina: null } },
        { availability: { [randomUUID()]: 8 } }
    ]) {
        assert.equal((await createSprint({ ...input, ...invalid })).status, 400);
    }
    assert.deepEqual(await (await list(f.project.id)).json(), { sprints: [] });

    const responses = await Promise.all([createSprint(input), createSprint(input)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
    const { sprint } = await responses[0].json();
    assert.deepEqual(sprint, { ...input, name: "Первый спринт", revision: 0 });
    assert.deepEqual(await (await list(other.id)).json(), { sprints: [] });

    const update = (body) => request(sprintPath + "/" + sprint.id, { method: "PATCH", body });
    const { availability: initialAvailability, ...basicFields } = input;
    const patch = { ...basicFields, expectedRevision: 0, name: "Обновлённый спринт", taskIds: [] };
    assert.equal((await update({ ...patch, projectId: other.id })).status, 404);
    assert.equal((await update({ ...patch, taskIds: [foreignCard.id] })).status, 400);
    const edits = await Promise.all([update(patch), update({ ...patch, name: "Параллельное изменение" })]);
    assert.deepEqual(edits.map(({ status }) => status).sort(), [200, 409]);
    const persisted = (await edits.find(({ status }) => status === 200).json()).sprint;
    assert.equal(persisted.revision, 1);
    assert.deepEqual(persisted.taskIds, []);
    assert.deepEqual(persisted.availability, initialAvailability);
    assert.equal((await createSprint(input)).status, 409);
    const changed = await update({ ...persisted, expectedRevision: 1, availability: { sofia: 9 } });
    assert.equal(changed.status, 200);
    const updatedSprint = (await changed.json()).sprint;
    assert.deepEqual(updatedSprint.availability, { sofia: 9 });
    assert.equal(await employeeCapacity(), capacityBefore);

    const olderId = randomUUID();
    await f.store.change((document) => {
        document.sprints.push({ ...basicFields, id: olderId, name: "Спринт без часов", revision: 0 });
        return document;
    });
    const withoutAvailability = (await (await list(f.project.id)).json()).sprints.find(({ id }) => id === olderId);
    assert.deepEqual(withoutAvailability.availability, {});
    assert.deepEqual((await (await list(other.id)).json()).sprints, []);

    await f.projects.update(other.id, { archived: true });
    assert.equal((await createSprint({ ...input, id: randomUUID(), projectId: other.id, taskIds: [] })).status, 409);
    await app.close();

    const restarted = await new TaskStore(f.dir).open();
    try {
        const service = new SprintService(restarted, new ProjectService(restarted, f.github));
        assert.deepEqual(service.list(f.project.id).find(({ id }) => id === input.id), updatedSprint);
        assert.deepEqual(service.list(f.project.id).find(({ id }) => id === olderId).availability, {});
        assert.deepEqual(service.list(other.id), []);
        assert.equal(restarted.list().length, 2);
        assert.equal(f.github.creates, 0);
    } finally {
        await restarted.close();
    }
});

test("sprint recommendations use saved hours and groups, and concurrent confirmations cannot overbook", async (t) => {
    const f = await fixture(t);
    const addCard = (fields = {}) => f.store.put({
        id: randomUUID(), requestId: randomUUID(), projectId: f.project.id, confirmedAt: "2026-12-01",
        column: "todo", title: "Задача", estimatedHours: 3, requiredGroups: ["backend"],
        requiredTechnologies: ["Node.js"], ...fields
    });
    const [first, second, assigned, done, outside] = await Promise.all([
        addCard(), addCard(), addCard({ assigneeId: "sofia" }),
        addCard({ assigneeId: "karina", column: "done", estimatedHours: 99 }),
        addCard({ assigneeId: "karina", estimatedHours: 99 })
    ]);
    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate: () => assert.fail("Sprint assignment called LLM") });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(() => app.close());
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const send = (path, body, method = "POST") => fetch(origin + path, {
        method, headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body)
    });
    const json = async (response, status) => {
        assert.equal(response.status, status);
        return response.json();
    };
    for (const [id, stack] of [["karina", []], ["sofia", ["Node.js"]]]) {
        const response = await send("/api/employees/" + id, { groups: ["backend"], stack, capacity: 0 }, "PATCH");
        assert.equal(response.status, 200);
    }
    const sprintId = randomUUID();
    const config = {
        id: sprintId, projectId: f.project.id, name: "Спринт",
        startDate: "2026-12-01", endDate: "2026-12-07",
        taskIds: [first.id, second.id, assigned.id, done.id],
        availability: { karina: 5.5, sofia: 6.5 }
    };
    await json(await send("/api/sprints", config), 201);
    const context = { sprintId, sprintRevision: 0, expectedRevision: 0 };
    const preview = (task, fields = {}) => send(`/api/tasks/${task.id}/assignment-preview`, {
        projectId: f.project.id, ...context, ...fields
    });
    const before = f.store.list();
    const plan = (fields = {}) => send("/api/sprints/plan-preview", { projectId: f.project.id, ...context, ...fields });
    const initialPlan = await json(await plan(), 200);
    assert.deepEqual(initialPlan.rows.map(({ id, assigneeId }) => [id, assigneeId]), [[first.id, "karina"], [second.id, "sofia"]]);
    const revisedPlan = await json(await plan({ choices: { [first.id]: "sofia" } }), 200);
    assert.deepEqual(revisedPlan.rows.map(({ assigneeId }) => assigneeId), ["sofia", "karina"]);
    const conflictPlan = await json(await plan({ choices: { [first.id]: "sofia", [second.id]: "sofia" } }), 200);
    assert.deepEqual(conflictPlan.rows.map(({ assigneeId, conflict }) => [assigneeId, conflict]), [["sofia", false], [null, true]]);
    assert.match(conflictPlan.rows[1].issue, /Недостаточно.*часов/);
    const drafts = ["Обработать запрос", "Написать тесты", "Обновить API"].map((title) => ({
        title, description: "Проверить " + title, estimatedHours: 3, requiredGroups: ["backend"]
    }));
    const draftPlan = await json(await plan({ drafts }), 200);
    assert.deepEqual(draftPlan.rows.map(({ assigneeId }) => assigneeId), ["karina", "sofia", null]);
    assert.deepEqual(draftPlan.loads.filter(({ capacity }) => capacity !== null).map(({ availableHours }) => availableHours).sort(), [0.5, 2.5]);
    assert.match(draftPlan.rows[2].issue, /Нет исполнителя/);
    assert.equal((await json(await plan({ drafts: [{ ...drafts[0], estimatedHours: -1 }] }), 400)).error.code, "task_hours");
    assert.equal((await json(await plan({ choices: { [outside.id]: "karina" } }), 409)).error.code, "sprint_plan_changed");
    assert.equal((await json(await plan({ sprintRevision: 1 }), 409)).error.code, "sprint_changed");
    assert.equal((await json(await plan({ projectId: randomUUID() }), 404)).error.code, "project_not_found");
    assert.equal((await fetch(origin + "/api/sprints/plan-preview", {
        method: "POST", headers: { Origin: "https://other.example", "Content-Type": "application/json" }, body: "{}"
    })).status, 403);
    assert.deepEqual(f.store.list(), before);
    const recommendation = await json(await preview(first), 200);
    assert.equal(recommendation.recommendedId, "karina");
    const [karina, sofia] = recommendation.candidates;
    assert.deepEqual([karina.employeeId, karina.availableHours, sofia.employeeId, sofia.availableHours], ["karina", 5.5, "sofia", 3.5]);
    assert.deepEqual(sofia.matchingTechnologies, ["Node.js"]);
    assert.equal((await json(await preview(first, { requiredGroups: ["design"] }), 200)).recommendedId, null);
    assert.equal((await json(await preview(done), 200)).recommendedId, null);
    assert.equal((await json(await preview(outside), 409)).error.code, "sprint_changed");
    assert.equal((await json(await preview(first, { sprintRevision: 1 }), 409)).error.code, "sprint_changed");
    assert.deepEqual(f.store.list(), before);
    const confirm = (task, fields = {}) => send("/api/tasks/" + task.id, {
        ...context, assigneeId: "karina", assignmentMode: "recommended", ...fields
    }, "PATCH");
    assert.equal((await json(await confirm(first, { assignmentMode: undefined }), 400)).error.code, "assignment_mode");
    const results = await Promise.all([confirm(first), confirm(second)]);
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
    assert.equal((await results.find((response) => response.status === 409).json()).error.code, "assignment_changed");
    assert.equal(f.store.list().filter((task) => [first.id, second.id].includes(task.id) && task.assigneeId === "karina").length, 1);

    await json(await send("/api/sprints/" + sprintId, { ...config, expectedRevision: 0, availability: { karina: 0 } }, "PATCH"), 200);
    const waiting = f.store.list().find((task) => [first.id, second.id].includes(task.id) && !task.assigneeId);
    assert.equal((await json(await confirm(waiting), 409)).error.code, "sprint_changed");
    const updated = await json(await preview(waiting, { sprintRevision: 1 }), 200);
    assert.equal(updated.recommendedId, null);
    assert.equal(updated.candidates.find((candidate) => candidate.employeeId === "karina").capacity, 0);
    assert.equal(updated.candidates.find((candidate) => candidate.employeeId === "sofia").capacity, null);
    assert.equal(f.github.creates, 0);
});

test("moving an existing sprint to Backlog preserves its cards, membership and other sprints", async (t) => {
    const f = await fixture(t);
    const projectId = f.project.id;
    const otherProject = await f.projects.connect({ repositoryId: 202 });
    const card = (column, fields = {}) => f.store.put({
        id: randomUUID(), requestId: randomUUID(), projectId, title: "Задача спринта", column, ...fields
    });
    const active = await card("review", {
        estimatedHours: 3, assigneeId: "karina", branch: "feat/existing",
        pullRequest: { status: "created", number: 7 }, editRevision: 4
    });
    const completed = await card("done");
    const archived = await card("progress", { archivedAt: "2026-12-03T11:00:00Z" });
    const backlog = await card("backlog");
    const later = await card("progress");

    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate: () => assert.fail("LLM called") });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(() => app.close());
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const post = (route, body) => fetch(origin + route, {
        method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body)
    });
    async function createSprint(name, cards) {
        const response = await post("/api/sprints", {
            id: randomUUID(), projectId, name, startDate: "2026-12-03", endDate: "2026-12-09",
            taskIds: cards.map(({ id }) => id), availability: { karina: 8 }
        });
        assert.equal(response.status, 201);
        return (await response.json()).sprint;
    }

    const selected = await createSprint("Текущий", [active, completed, backlog, archived]);
    const other = await createSprint("Следующий", [later]);
    const route = `/api/sprints/${selected.id}/backlog`;
    assert.equal((await post(route, { projectId: otherProject.id, sprintRevision: 0 })).status, 404);
    assert.equal((await post(route, { projectId, sprintRevision: 1 })).status, 409);
    assert.deepEqual(f.store.list({ includeArchived: true }), [active, completed, archived, backlog, later]);

    const body = { projectId, sprintRevision: selected.revision };
    const responses = await Promise.all([post(route, body), post(route, body)]);
    assert.ok(responses.every((response) => response.status === 200));
    const results = await Promise.all(responses.map((response) => response.json()));
    assert.deepEqual(results.map(({ moved }) => moved).sort(), [0, 2]);
    assert.deepEqual(results[0].taskIds, [active.id, completed.id, backlog.id]);
    const saved = f.store.list({ includeArchived: true });
    for (const [original, updated] of [[active, saved[0]], [completed, saved[1]]]) {
        assert.deepEqual(updated, { ...original, column: "backlog", updatedAt: updated.updatedAt });
    }
    assert.deepEqual(saved.slice(2), [archived, backlog, later]);
    assert.deepEqual(f.store.sprints(), [selected, other]);
    assert.equal(f.github.creates + f.github.pullRequestCreates, 0);
});

test("decomposed sprint work saves atomically in Backlog and retries independently of branch creation", async (t) => {
    const f = await fixture(t);
    const other = await f.projects.connect({ repositoryId: 202 });
    const planned = [
        { title: "Выгрузка CSV", description: "Выгружать только задачи текущего проекта.", estimatedHours: 3, requiredGroups: ["backend"] },
        { title: "Тесты выгрузки", description: "Проверить пустую выборку.", estimatedHours: 2, requiredGroups: ["backend"] }
    ];
    const { createLlm } = require("../lib/llm");
    const generate = createLlm(f.config.llm, {
        fetchFn: async () => Response.json({ choices: [{ message: { content: JSON.stringify({ tasks: planned }) } }] })
    });
    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(() => { if (app.server.listening) return app.close(); });
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const send = (path, body, method = "POST", headers = {}) => fetch(origin + path, {
        method, headers: { "Content-Type": "application/json", Origin: origin, ...headers }, body: JSON.stringify(body)
    });
    const json = async (response, status) => {
        const body = await response.json();
        assert.equal(response.status, status, JSON.stringify(body));
        return body;
    };
    const projectId = f.project.id;
    await json(await send("/api/employees/karina", { groups: ["backend"] }, "PATCH"), 200);
    const card = async (fields = {}) => f.store.put({
        id: randomUUID(), requestId: randomUUID(), projectId, confirmedAt: "2026-12-03",
        title: "Занятость", assigneeId: "karina", column: "todo", estimatedHours: 3, ...fields
    });
    const [assigned, later, foreign, spare] = await Promise.all([
        card(), card({ estimatedHours: 30 }), card({ projectId: other.id, estimatedHours: 40 }),
        card({ assigneeId: null, estimatedHours: 1, requiredGroups: ["backend"] })
    ]);
    const config = {
        projectId, id: randomUUID(), name: "Основной", startDate: "2026-12-01", endDate: "2026-12-07",
        taskIds: [spare.id], availability: { karina: 6 }
    };
    const sprint = async (patch) => json(await send("/api/sprints", { ...config, id: randomUUID(), ...patch }), 201);
    await sprint({ id: config.id });
    await sprint({ startDate: "2026-12-07", endDate: "2026-12-09", taskIds: [assigned.id] });
    await sprint({ startDate: "2026-12-06", taskIds: [assigned.id] });
    await sprint({ startDate: "2026-12-08", endDate: "2026-12-16", taskIds: [later.id] });
    await sprint({ projectId: other.id, taskIds: [foreign.id] });
    const initialTasks = f.store.list().length;
    const { tasks: drafts } = await json(await send("/api/ai/decompose", { projectId, prompt: "Добавить выгрузку CSV" }), 200);
    const base = { projectId, sprintId: config.id, sprintRevision: 0, drafts };
    const preview = (body = base) => send("/api/sprints/plan-preview", body);
    const save = (body, headers) => send("/api/sprints/plan", body, "POST", headers);
    const first = await json(await preview(), 200);
    assert.deepEqual(first.rows.map(({ assigneeId }) => assigneeId), ["karina", null]);
    assert.equal(first.loads.find(({ employeeId }) => employeeId === "karina").assignedHours, 6);
    assert.equal(f.store.list().length, initialTasks);

    const stale = { ...base, version: first.version, requestId: randomUUID() };
    assert.equal((await json(await save(stale, { "Sec-Fetch-Site": "cross-site" }), 403)).error.code, "origin");
    await json(await send("/api/tasks/" + spare.id, { expectedRevision: 0, assigneeId: "karina" }, "PATCH"), 200);
    assert.equal((await json(await save(stale), 409)).error.code, "sprint_plan_changed");
    assert.equal(f.store.list().length, initialTasks);
    assert.equal(f.store.sprints().find(({ id }) => id === config.id).revision, 0);

    const current = await json(await preview(), 200);
    assert.deepEqual(current.rows.map(({ assigneeId }) => assigneeId), [null, "karina"]);
    const manual = { ...base, choices: { "draft-0": "karina" } };
    const conflict = await json(await preview(manual), 200);
    assert.equal(conflict.rows[0].conflict, true);
    assert.equal((await json(await save({ ...manual, requestId: randomUUID(), version: conflict.version }), 409)).error.code, "sprint_plan_conflict");
    const request = { ...base, version: current.version, requestId: randomUUID() };
    const competing = { ...request, requestId: randomUUID() };
    const responses = await Promise.all([save(request), save(request), save(competing)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201, 409]);
    const taskIds = (await responses[0].json()).taskIds;
    assert.deepEqual((await responses[1].json()).taskIds, taskIds);
    assert.equal((await responses[2].json()).error.code, "sprint_changed");
    assert.equal((await json(await save({ ...request, drafts: drafts.slice(0, 1) }), 409)).error.code, "sprint_plan_request");

    const cards = f.store.list().filter(({ id }) => taskIds.includes(id));
    assert.equal(f.store.list().length, initialTasks + drafts.length);
    assert.deepEqual(cards.map(({ title, description, estimatedHours, requiredGroups, column, projectId, assigneeId, branch }) => ({
        title, description, estimatedHours, requiredGroups, column, projectId, assigneeId, branch
    })), drafts.map((draft, index) => ({ ...draft, column: "backlog", projectId, assigneeId: index ? "karina" : null, branch: null })));
    assert.ok(cards.every(({ confirmedAt }) => confirmedAt));
    const selected = f.store.sprints().find(({ id }) => id === config.id);
    assert.deepEqual(selected.taskIds, [...taskIds, spare.id].sort());
    assert.equal(selected.revision, 1);
    assert.equal(f.github.creates, 0);
    const { task: manuallyAssigned } = await json(await send("/api/tasks/" + cards[0].id, {
        expectedRevision: 0, assigneeId: "sofia"
    }, "PATCH"), 200);
    assert.equal(manuallyAssigned.assigneeId, "sofia");
    assert.equal(manuallyAssigned.branch, null);
    const branchPath = "/api/tasks/" + cards[0].id + "/confirm";
    const { task } = await json(await send(branchPath, {}), 200);
    assert.equal(task.state, "branch_created");
    assert.equal(task.column, "backlog");
    assert.equal(task.description, cards[0].description);
    assert.equal((await json(await send(branchPath, {}), 200)).task.branch, task.branch);
    assert.equal(f.github.creates, 1);

    await app.close();
    const reopened = await new TaskStore(f.dir).open();
    try {
        const projects = new ProjectService(reopened, f.github);
        const service = new SprintService(reopened, projects);
        assert.deepEqual(await service.savePlan(request), { taskIds, created: false });
        assert.equal(reopened.list().length, initialTasks + drafts.length);
    } finally {
        await reopened.close();
    }
});
