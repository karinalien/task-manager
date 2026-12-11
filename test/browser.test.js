const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { specification } = require("./helpers");

class Element {
    constructor(tag = "div") { this.tag = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.value = ""; this.disabled = false; }
    get valueAsNumber() { return this.value === "" ? NaN : Number(this.value); }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    replaceChildren(...children) { this.children = []; children.forEach((child) => this.appendChild(child)); }
    remove() { this.parent.children = this.parent.children.filter((child) => child !== this); }
    querySelector(tag) {
        for (const child of this.children) {
            const result = child.tag === tag ? child : child.querySelector(tag);
            if (result) return result;
        }
        return null;
    }
    setAttribute() {}
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    set innerHTML(value) { throw new Error(`Unsafe HTML interpolation: ${value}`); }
}
const projectA = { id: "00000000-0000-4000-8000-000000000001", fullName: "example/books", repositoryId: 101, baseBranch: "main", archived: false };
const projectB = { ...projectA, id: "00000000-0000-4000-8000-000000000002", repositoryId: 202, fullName: "example/habits" };
const draftKey = (id) => `task-manager.pending-create.v2:${id}`;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function browser(handler, draft = null, page = "index", search = "", session = new Map()) {
    const html = fs.readFileSync(require.resolve(`../${page}.html`), "utf8");
    const nodes = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map((match) => [match[1], new Element()]));
    const storage = new Map(draft ? [[draftKey(draft.projectId), JSON.stringify(draft)]] : []);
    const calls = [];
    const intervals = [];
    const context = vm.createContext({
        document: { getElementById: (id) => nodes[id], createElement: (tag) => new Element(tag) },
        localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
        sessionStorage: { getItem: (key) => session.get(key) ?? null, setItem: (key, value) => session.set(key, value) },
        setInterval: (callback) => intervals.push(callback),
        DecompositionDraft: require("../public/js/decomposition-draft"),
        TaskWorkStatuses: require("../public/js/task-work-status"), EmployeeOptions: require("../public/js/employee-options"), crypto: { randomUUID }, AbortSignal, URL, URLSearchParams, location: { search },
        fetch: async (url, options) => {
            calls.push({ url, options });
            let result;
            if (url === "/api/status") result = { configured: true };
            else if (url === "/api/projects" && options.method !== "POST") result = { projects: [projectA, projectB] };
            else result = await handler(url, options);
            return { ok: !result?.__status || result.__status < 400, status: result?.__status || 200, json: async () => result };
        }
    });
    if (page === "index") {
        for (const file of ["task-decomposition.js", "sprint-editor.js", "sprint-plan.js", "test-assistant.js"]) {
            vm.runInContext(fs.readFileSync(require.resolve("../public/js/" + file), "utf8"), context);
        }
    }
    vm.runInContext(fs.readFileSync(require.resolve(page === "index" ? "../script.js" : "../projects.js"), "utf8"), context);
    return { nodes, storage, session, context, calls, intervals };
}
const task = (patch = {}) => ({ ...specification, branch: "feat/example", projectId: projectA.id, repository: projectA.fullName, id: "task-1", column: "todo", state: "branch_created", branchUrl: "https://github.com/example/books/tree/feat/example", ...patch });

test("the test assistant restores a proposal and disables discard after an uncertain GitHub write", async () => {
    const saved = {
        id: "test-proposal", head: "a".repeat(40), branch: "feat/example", diff: "+Новый тест",
        check: { status: "passed", output: "Тесты прошли" }
    };
    let proposal = null;
    const f = browser(async (url, options) => {
        if (url.startsWith("/api/tasks?")) return { tasks: [task()] };
        if (url.includes("/test-assistant/proposal?")) return { proposal };
        if (url.endsWith("/test-assistant/preview")) {
            proposal = saved;
            return proposal;
        }
        if (url.endsWith("/test-assistant/decide")) {
            assert.equal(JSON.parse(options.body).action, "apply");
            proposal = { ...proposal, applyUncertain: true };
            return { __status: 409, error: { code: "test_commit_unknown", message: "Подтвердите повторно." } };
        }
        return [];
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    const open = f.nodes.taskDialogContent.children.find((child) => child.textContent === "Проверка функции");
    await open.listeners.click();
    await f.nodes.testAssistantForm.listeners.submit({ preventDefault() {} });
    assert.equal(f.nodes.testAssistantDiff.textContent, saved.diff);
    f.nodes.closeTestAssistant.listeners.click();
    f.nodes.testAssistantDialog.listeners.close();

    await open.listeners.click();
    assert.equal(f.nodes.testAssistantPreview.hidden, false);
    assert.equal(f.nodes.testAssistantDiff.textContent, saved.diff);
    assert.equal(f.nodes.testAssistantOutput.textContent, saved.check.output);
    assert.equal(f.nodes.applyTests.disabled, false);
    await f.nodes.applyTests.listeners.click();
    assert.equal(f.nodes.discardTests.disabled, true);
    assert.equal(f.nodes.applyTests.textContent, "Повторить подтверждение");
});

test("sprint workload tracks selected unfinished cards and edited hours without saving", async () => {
    const sprint = {
        id: randomUUID(), revision: 0, projectId: projectA.id, name: "Первый спринт",
        startDate: "2026-12-01", endDate: "2026-12-07", taskIds: ["a", "b", "c", "d", "f"],
        availability: { karina: 2, qwen: 0 }
    };
    const cards = [
        task({ id: "a", assigneeId: "karina", estimatedHours: 3.5 }),
        task({ id: "b", assigneeId: "karina", estimatedHours: null }),
        task({ id: "c", assigneeId: null, estimatedHours: 2 }),
        task({ id: "d", assigneeId: "karina", estimatedHours: 99, column: "done" }),
        task({ id: "e", assigneeId: "karina", estimatedHours: 99 }),
        task({ id: "f", assigneeId: "sofia", estimatedHours: 1 })
    ];
    const f = browser(async (url, options) => {
        assert.ok(!options.method || options.method === "GET");
        if (url.startsWith("/api/sprints?")) return { sprints: [sprint] };
        if (url.startsWith("/api/tasks?")) {
            assert.equal(new URLSearchParams(url.split("?")[1]).get("projectId"), projectA.id);
            return { tasks: cards };
        }
        return [{ id: "karina", name: "Карина" }, { id: "sofia", name: "София" }, { id: "qwen", name: "Qwen" }];
    });
    await tick();
    await f.nodes.openSprints.listeners.click();
    const [karina, sofia, qwen] = f.nodes.sprintAvailability.children;
    const [input] = karina.children[0].children;
    const [load, balance] = karina.children[1].children;
    assert.equal(f.nodes.sprintWorkload.textContent, "Незавершённые карточки · оценено 6,5 ч · без оценки — 1 · без исполнителя — 1");
    assert.equal(load.textContent, "Загрузка 3,5 ч · без оценки — 1");
    assert.equal(balance.textContent, "Перегрузка на 1,5 ч");
    assert.equal(balance.className, "sprint-overload");
    assert.equal(sofia.children[1].children[1].textContent, "Часы не заданы");
    assert.equal(qwen.children[1].children[1].textContent, "Остаток 0 ч");

    input.value = "5";
    input.listeners.input();
    assert.equal(balance.textContent, "Остаток 1,5 ч");
    assert.equal(balance.className, "");
    const checkbox = f.nodes.sprintCards.children[0].children[0];
    checkbox.checked = false;
    checkbox.listeners.change();
    assert.equal(f.nodes.sprintWorkload.textContent, "Незавершённые карточки · оценено 3 ч · без оценки — 1 · без исполнителя — 1");
    assert.equal(balance.textContent, "Остаток 5 ч");
    assert.ok(f.calls.every(({ options }) => !options.method || options.method === "GET"));
});

test("sprint recommends from saved inputs and waits for an explicit confirmation", async () => {
    const sprint = {
        id: randomUUID(), revision: 3, projectId: projectA.id, name: "Спринт",
        startDate: "2026-12-01", endDate: "2026-12-07", taskIds: ["ready", "done", "draft"],
        availability: { karina: 4 }
    };
    let cards = [
        task({ id: "ready", editRevision: 2, estimatedHours: 3, assigneeId: null }),
        task({ id: "done", column: "done" }),
        task({ id: "draft", branch: null, state: "draft_ready" })
    ];
    const context = { sprintId: sprint.id, sprintRevision: 3, expectedRevision: 2 };
    const f = browser(async (url, options) => {
        if (url.startsWith("/api/sprints?")) return { sprints: [sprint] };
        if (url.startsWith("/api/tasks?")) return { tasks: cards };
        if (url === "/api/tasks/ready/assignment-preview") {
            assert.equal(options.method, "POST");
            assert.deepEqual(JSON.parse(options.body), { ...context, projectId: projectA.id });
            return {
                ready: true, estimatedHours: 3, recommendedId: "karina",
                candidates: [
                    { employeeId: "karina", name: "Карина", capacity: 4, projectedHours: 3, eligible: true },
                    { employeeId: "sofia", name: "София", eligible: false }
                ]
            };
        }
        if (url === "/api/tasks/ready") {
            assert.equal(options.method, "PATCH");
            assert.deepEqual(JSON.parse(options.body), { ...context, assigneeId: "karina", assignmentMode: "recommended" });
            const updated = { ...cards[0], assigneeId: "karina", editRevision: 3 };
            cards = [updated, ...cards.slice(1)];
            return { task: updated };
        }
        return [{ id: "karina", name: "Карина" }];
    });
    await tick();
    await f.nodes.openSprints.listeners.click();
    assert.deepEqual(f.nodes.sprintAssignmentTask.children.map((option) => option.value), ["ready"]);
    await f.nodes.previewSprintAssignment.listeners.click();
    assert.equal(f.nodes.sprintAssignmentResult.hidden, false);
    assert.equal(f.nodes.sprintAssignmentEmployee.children[0].textContent, "Карина · останется 1 ч");
    assert.equal(f.nodes.sprintAssignmentEmployee.children.length, 1);
    assert.ok(!f.calls.some(({ options }) => options.method === "PATCH"));

    const input = f.nodes.sprintAvailability.children[0].children[0].children[0];
    input.value = "4.5";
    input.listeners.input();
    assert.equal(f.nodes.previewSprintAssignment.disabled, true);
    assert.equal(f.nodes.sprintAssignmentResult.hidden, true);
    await f.nodes.applySprintAssignment.listeners.click();
    assert.ok(!f.calls.some(({ options }) => options.method === "PATCH"));

    input.value = "4";
    input.listeners.input();
    await f.nodes.previewSprintAssignment.listeners.click();
    await f.nodes.applySprintAssignment.listeners.click();
    assert.equal(f.nodes.sprintAssignmentStatus.textContent, "Исполнитель назначен.");
    assert.equal(f.nodes.sprintAvailability.children[0].children[1].children[1].textContent, "Остаток 1 ч");
    assert.equal(f.calls.filter(({ options }) => options.method === "PATCH").length, 1);
});

test("sprint editor sends saved existing cards to Backlog without saving edits to the sprint", async () => {
    const sprint = {
        id: randomUUID(), revision: 3, projectId: projectA.id, name: "Первый спринт",
        startDate: "2026-12-03", endDate: "2026-12-09", taskIds: ["a"], availability: {}
    };
    let cards = [task({ id: "a" }), task({ id: "b" })];
    const f = browser(async (url, options) => {
        if (url.startsWith("/api/sprints?")) return { sprints: [sprint] };
        if (url.startsWith("/api/tasks?")) return { tasks: cards };
        if (url === `/api/sprints/${sprint.id}/backlog`) {
            assert.equal(options.method, "POST");
            assert.deepEqual(JSON.parse(options.body), { projectId: projectA.id, sprintRevision: 3 });
            cards = [{ ...cards[0], column: "backlog" }, cards[1]];
            return { moved: 1, taskIds: ["a"] };
        }
        return [];
    });
    await tick();
    await f.nodes.openSprints.listeners.click();
    const button = f.nodes.sprintToBacklog;
    const checkbox = f.nodes.sprintCards.children[0].children[0];
    assert.equal(button.hidden, false);
    assert.equal(button.disabled, false);
    checkbox.checked = false;
    checkbox.listeners.change();
    assert.equal(button.disabled, true);
    checkbox.checked = true;
    checkbox.listeners.change();
    f.nodes.sprintName.value = "Несохранённое название";
    await button.listeners.click();
    assert.equal(f.nodes.sprintName.value, "Несохранённое название");
    assert.match(f.nodes.sprintStatus.textContent, /Перемещено карточек — 1/);
    assert.equal(button.disabled, true);
    assert.equal(cards[1].column, "todo");
});

test("sprint draft saves only after review, refreshes stale loads and retries the same write", async () => {
    const sprint = {
        id: randomUUID(), revision: 3, projectId: projectA.id, name: "Спринт",
        startDate: "2026-12-01", endDate: "2026-12-07", taskIds: ["task-1"],
        availability: { karina: 6, sofia: 6 }
    };
    const draft = { title: "Добавить CSV", description: "Экспортировать выборку", estimatedHours: 3, requiredGroups: ["backend"] };
    const people = [{ id: "karina", name: "Карина" }, { id: "sofia", name: "София" }];
    const candidates = people.map(({ id, name }) => ({ employeeId: id, name }));
    const requests = [];
    const saves = [];
    let volume = 0;
    const storage = new Map([["task-manager.decomposition.v1:" + projectA.id, JSON.stringify({ source: "Добавить выгрузку", tasks: [draft] })]]);
    const f = browser(async (url, options) => {
        if (url.startsWith("/api/sprints?")) return { sprints: [sprint] };
        if (url.startsWith("/api/tasks?")) return { tasks: [task({ estimatedHours: 3, assigneeId: null })] };
        if (url === "/api/sprints/plan") {
            assert.equal(options.method, "POST");
            const body = JSON.parse(options.body);
            saves.push(body);
            if (body.version !== String(volume)) return { __status: 409, error: { code: "sprint_plan_changed" } };
            if (saves.length === 2) throw new Error("Lost response");
            return { taskIds: ["saved-task"] };
        }
        if (url !== "/api/sprints/plan-preview") return people;
        assert.equal(options.method, "POST");
        const body = JSON.parse(options.body);
        requests.push(body);
        assert.equal(body.projectId, projectA.id);
        assert.equal(body.sprintId, sprint.id);
        assert.equal(body.sprintRevision, sprint.revision);
        const id = body.drafts ? "draft-0" : "task-1";
        const assigneeId = body.choices[id] || "sofia";
        return {
            version: String(volume),
            rows: [{ id, ...draft, assigneeId, issue: "", candidates }],
            loads: [{ employeeId: assigneeId, capacity: 6, assignedHours: 3 + volume, availableHours: 3 - volume }]
        };
    }, null, "index", "", storage);
    await tick();
    await f.nodes.openSprints.listeners.click();
    await f.nodes.planSprintCards.listeners.click();
    assert.equal(f.nodes.sprintPlanDialog.open, true);
    assert.equal(requests[0].drafts, undefined);
    f.nodes.closeSprintPlan.listeners.click();
    f.nodes.closeSprints.listeners.click();

    f.nodes.openDecomposition.listeners.click();
    await f.nodes.planSubtasks.listeners.click();
    assert.deepEqual(requests[1].drafts, [draft]);
    assert.equal(saves.length, 0);
    const picker = f.nodes.sprintPlanRows.children[0].querySelector("select");
    assert.equal(picker.children[0].textContent, "Предложено: София");
    picker.value = "karina";
    await picker.listeners.change();
    assert.deepEqual(requests[2].choices, { "draft-0": "karina" });
    assert.match(f.nodes.sprintPlanLoad.children[0].textContent, /Карина.*остаток 3 ч/);

    volume = 1;
    await f.nodes.confirmSprintPlan.listeners.click();
    assert.match(f.nodes.sprintPlanStatus.textContent, /Данные изменились/);
    assert.equal(f.nodes.confirmSprintPlan.disabled, false);
    await f.nodes.confirmSprintPlan.listeners.click();
    assert.equal(f.nodes.confirmSprintPlan.textContent, "Повторить сохранение");
    assert.equal(JSON.parse(storage.values().next().value).saveRequest.requestId, saves[1].requestId);

    f.nodes.closeSprintPlan.listeners.click();
    await f.nodes.planSubtasks.listeners.click();
    assert.equal(f.nodes.confirmSprintPlan.textContent, "Повторить сохранение");
    await f.nodes.confirmSprintPlan.listeners.click();
    assert.deepEqual(saves[2], saves[1]);
    assert.deepEqual(saves[2].choices, { "draft-0": "karina" });
    assert.equal(f.nodes.sprintPlanDialog.open, false);
    assert.deepEqual(JSON.parse(storage.values().next().value).tasks, []);
});

test("decomposition editor preserves revised tasks and the source after a failed replacement", async () => {
    let requests = 0;
    const proposed = { title: "<img src=x onerror=alert(1)>", description: "Вывести результат", estimatedHours: 2, requiredGroups: ["backend"] };
    const f = browser(async (url, options) => {
        if (url !== "/api/ai/decompose") return { tasks: [] };
        assert.equal(options.method, "POST");
        assert.deepEqual(JSON.parse(options.body), { projectId: projectA.id, prompt: "Добавить CSV-выгрузку" });
        if (++requests === 1) return { tasks: [proposed, { ...proposed, title: "Написать тесты", description: "Проверить формат CSV" }] };
        return { __status: 502, error: { message: "ИИ временно недоступен" } };
    });
    await tick();
    f.nodes.taskInput.value = "Добавить CSV-выгрузку";
    f.nodes.openDecomposition.listeners.click();
    assert.equal(f.nodes.decompositionDialog.open, true);
    await f.nodes.generateDecomposition.listeners.click();
    const list = f.nodes.decompositionList;
    const first = list.children[0];
    assert.equal(first.children[0].textContent, proposed.title + " · 2 ч");
    const title = first.querySelector("input");
    title.value = "Уточнённая подзадача";
    title.listeners.input();
    const description = first.querySelector("textarea");
    description.value = "Добавить заголовок CSV";
    description.listeners.input();
    const hours = first.children[3].querySelector("input");
    hours.value = "1.5";
    hours.listeners.input();
    const choices = first.children[4].children;
    const backend = choices.find((label) => label.children[1]?.textContent === "Backend").querySelector("input");
    backend.checked = false;
    backend.listeners.change();
    list.children[1].children.at(-1).listeners.click();
    f.nodes.appendSubtask.listeners.click();
    const newTitle = list.children[1].querySelector("input");
    newTitle.value = "Ручная подзадача";
    newTitle.listeners.input();
    await f.nodes.generateDecomposition.listeners.click();
    assert.equal(f.nodes.decompositionStatus.textContent, "ИИ временно недоступен");
    f.nodes.closeDecomposition.listeners.click();
    f.nodes.openDecomposition.listeners.click();
    assert.deepEqual(list.children.map((item) => item.children[0].textContent), ["Уточнённая подзадача · 1.5 ч", "Ручная подзадача"]);
    assert.equal(list.children[0].querySelector("textarea").value, "Добавить заголовок CSV");
    assert.equal(list.children[0].children[4].children.find((label) => label.children[1]?.textContent === "Backend").querySelector("input").checked, false);
    assert.equal(f.nodes.decompositionSource.value, "Добавить CSV-выгрузку");
    assert.deepEqual(f.calls.filter((item) => item.options.method === "POST").map((item) => item.url), ["/api/ai/decompose", "/api/ai/decompose"]);
});

test("a malformed successful decomposition response preserves the editor and draft after reloading the tab", async () => {
    const run = (session, search = "") => browser(async () => ({ tasks: [] }), null, "index", search, session);
    const first = run(new Map());
    await tick();
    first.nodes.openDecomposition.listeners.click();
    const source = first.nodes.decompositionSource;
    source.value = "Описать проверку экспорта CSV";
    source.listeners.input();
    first.nodes.appendSubtask.listeners.click();
    const row = first.nodes.decompositionList.children[0];
    const title = row.querySelector("input");
    title.value = "Проверить пустой файл";
    title.listeners.input();
    const description = row.querySelector("textarea");
    description.value = "Проверить заголовки при пустой выборке";
    description.listeners.input();
    await first.nodes.generateDecomposition.listeners.click();
    assert.match(first.nodes.decompositionStatus.textContent, /неполный или неверный список/);
    assert.equal(first.nodes.decompositionList.children[0], row);
    assert.equal(first.nodes.generateDecomposition.disabled, false);

    const reloaded = run(first.session);
    await tick();
    reloaded.nodes.openDecomposition.listeners.click();
    assert.equal(reloaded.nodes.decompositionSource.value, source.value);
    const restored = reloaded.nodes.decompositionList.children[0];
    assert.equal(restored.querySelector("input").value, title.value);
    assert.equal(restored.querySelector("textarea").value, description.value);

    const otherProject = run(first.session, `?projectId=${projectB.id}`);
    await tick();
    otherProject.nodes.openDecomposition.listeners.click();
    assert.equal(otherProject.nodes.decompositionSource.value, "");
    assert.equal(otherProject.nodes.decompositionList.children.length, 0);
});

test("browser guards double Enter and renders model output as text", async () => {
    let release;
    let creates = 0;
    const f = browser(async (url, options) => {
        if (options.method !== "POST") return { tasks: [] };
        creates++;
        await new Promise((resolve) => { release = resolve; });
        return { task: task({ title: "<img src=x onerror=alert(1)>" }) };
    });
    await tick();
    assert.equal(f.nodes.taskComposer.hidden, true);
    f.nodes.toggleTaskComposer.listeners.click();
    assert.equal(f.nodes.taskComposer.hidden, false);
    f.nodes.taskInput.value = "Новая задача";
    f.nodes.toggleTaskComposer.listeners.click();
    f.nodes.toggleTaskComposer.listeners.click();
    assert.equal(f.nodes.taskInput.value, "Новая задача");
    const first = f.nodes.addTaskButton.listeners.click();
    await tick();
    f.nodes.taskInput.listeners.keydown({ key: "Enter", preventDefault() {} });
    assert.equal(creates, 1);
    assert.equal(f.nodes.addTaskButton.disabled, true);
    release();
    await first;
    assert.equal(f.nodes.todo.children[0].children[0].textContent, "<img src=x onerror=alert(1)>");
    assert.equal(f.nodes.addTaskButton.disabled, false);
    assert.equal(f.nodes.taskComposer.hidden, true);
    assert.equal(f.storage.size, 0);
});

test("browser retains the same requestId after a lost response", async () => {
    let calls = 0;
    const ids = [];
    const f = browser(async (url, options) => {
        if (options.method !== "POST") return { tasks: [] };
        ids.push(JSON.parse(options.body).requestId);
        if (++calls === 1) throw new Error("Network lost");
        return { task: task({ state: "branch_error", error: { message: "Недостаточно прав" } }) };
    });
    await tick();
    f.nodes.toggleTaskComposer.listeners.click();
    f.nodes.taskInput.value = "Новая задача";
    await f.nodes.addTaskButton.listeners.click();
    assert.equal(f.storage.size, 1);
    assert.equal(f.nodes.taskComposer.hidden, false);
    const pending = JSON.parse(f.storage.get(draftKey(projectA.id)));
    const reloaded = browser(async () => ({ tasks: [] }), pending);
    await tick();
    assert.equal(reloaded.nodes.taskComposer.hidden, false);
    assert.equal(reloaded.nodes.taskInput.value, "Новая задача");
    await f.nodes.addTaskButton.listeners.click();
    assert.equal(ids[0], ids[1]);
    assert.equal(f.storage.size, 0);
});

test("board search and drag/drop preserve project tasks and only request a status change", async () => {
    let mutation;
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (options.method === "POST") {
            mutation = { url, body: JSON.parse(options.body) };
            return { task: task({ column: "review" }) };
        }
        return { tasks: [task(), task({ id: "task-2", title: "Другая задача", acceptanceCriteria: [] })] };
    });
    await tick();
    f.nodes.taskSearch.value = "Форма";
    f.nodes.taskSearch.listeners.input();
    assert.equal(f.nodes.todo.children.length, 1);
    assert.equal(f.nodes.todoCount.textContent, "1");
    f.nodes.taskSearch.value = "";
    f.nodes.taskSearch.listeners.input();
    assert.equal(f.nodes.todo.children.length, 2);
    f.nodes.review.listeners.drop({ preventDefault() {}, dataTransfer: { getData: () => "task-1" } });
    await tick();
    assert.equal(mutation.url, "/api/tasks/task-1/column");
    assert.equal(mutation.body.column, "review");
    assert.equal(f.nodes.review.children.length, 1);
    assert.equal(f.nodes.reviewCount.textContent, "1");
});

test("board renders five columns and supports drops into every status", async () => {
    const moved = [];
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (options.method === "POST") {
            const body = JSON.parse(options.body);
            moved.push(body.column);
            return { task: task({ column: body.column }) };
        }
        return { tasks: [task()] };
    });
    await tick();
    for (const column of ["backlog", "todo", "progress", "review", "done"]) {
        assert.ok(f.nodes[column]);
        f.nodes[column].listeners.drop({ preventDefault() {}, dataTransfer: { getData: () => "task-1" } });
        await tick();
    }
    assert.deepEqual(moved, ["backlog", "todo", "progress", "review", "done"]);
    assert.equal(f.nodes.doneCount.textContent, "1");
});

test("board card and details show the linked PR and automatic review state", async () => {
    const reviewed = task({
        column: "review",
        pullRequest: { status: "created", number: 17, url: "https://github.com/example/books/pull/17" },
        review: { state: "completed", headSha: "a".repeat(40), summary: "Замечаний не найдено.", reviewUrl: "https://github.com/example/books/pull/17#pullrequestreview-2" }
    });
    const f = browser(async (url) => url === "/api/employees" ? [] : { tasks: [reviewed] });
    await tick();
    const card = f.nodes.review.children[0];
    const prLink = card.children.find((child) => child.tag === "a");
    assert.equal(prLink.textContent, "PR #17");
    assert.equal(prLink.href, reviewed.pullRequest.url);
    card.children[0].listeners.click();
    const dialog = f.nodes.taskDialogContent;
    const review = dialog.children.find((child) => child.className === "task-review-result");
    assert.ok(review.children.some((child) => child.textContent?.includes("Замечаний не найдено")));
    assert.ok(review.children.some((child) => child.tag === "a" && child.textContent === "Открыть результат в GitHub"));
    assert.ok(review.children.some((child) => child.textContent?.includes("Проверенный коммит: aaaaaaaa")));
});

test("saved tasks resolve a matching pending draft in their own project", async () => {
    const draft = { projectId: projectA.id, requestId: randomUUID(), title: "Черновик" };
    const f = browser(async () => ({ tasks: [task({ requestId: draft.requestId, column: "review" })] }), draft);
    await tick();
    assert.equal(f.nodes.review.children.length, 1);
    assert.equal(f.storage.size, 0);
    assert.equal(f.nodes.taskInput.value, "");
});

test("switching project during generation does not render task A on board B", async () => {
    let release;
    const f = browser(async (url, options) => {
        if (options.method !== "POST") return { tasks: [] };
        const body = JSON.parse(options.body);
        assert.equal(body.projectId, projectA.id);
        await new Promise((resolve) => { release = resolve; });
        return { task: task() };
    });
    await tick();
    f.nodes.taskInput.value = "Задача проекта A";
    const creating = f.nodes.addTaskButton.listeners.click();
    await tick();
    await vm.runInContext(`selectProject("${projectB.id}")`, f.context);
    release();
    await creating;
    assert.equal(f.session.get("task-manager.active-project.v1"), projectB.id);
    assert.equal(f.nodes.todo.children.length, 0);
    assert.ok(f.calls.some((call) => call.url.includes(`projectId=${projectB.id}`)));
});

test("late board A response cannot overwrite the newer board B", async () => {
    let release;
    const f = browser(async (url) => {
        if (url.includes(projectA.id)) await new Promise((resolve) => { release = resolve; });
        return { tasks: [task({ projectId: url.includes(projectA.id) ? projectA.id : projectB.id, title: url.includes(projectA.id) ? "A" : "B" })] };
    });
    await tick();
    await vm.runInContext(`selectProject("${projectB.id}")`, f.context);
    release();
    await tick();
    assert.equal(f.nodes.todo.children[0].children[0].textContent, "B");
});


test("board validates project URL and loads only the selected project", async () => {
    const f = browser(async (url) => {
        assert.equal(url, `/api/tasks?projectId=${projectB.id}`);
        return { tasks: [] };
    }, null, "index", `?projectId=${projectB.id}`);
    await tick();
    assert.equal(f.nodes.projectInfo.textContent, projectB.fullName);
    assert.equal(f.session.get("task-manager.active-project.v1"), projectB.id);
    const invalid = browser(async (url) => {
        assert.equal(url, `/api/tasks?projectId=${projectA.id}`);
        return { tasks: [] };
    }, null, "index", "?projectId=https://untrusted.example/repo");
    await tick();
    assert.equal(invalid.nodes.projectInfo.textContent, projectA.fullName);
});

test("projects page persists selection and links to its board without loading tasks", async () => {
    const f = browser(async (url) => { throw new Error(`Unexpected request ${url}`); }, null, "projects");
    await tick();
    f.nodes.projectSelect.value = projectB.id;
    await f.nodes.projectSelect.listeners.change();
    assert.equal(f.session.get("task-manager.active-project.v1"), projectB.id);
    assert.equal(f.nodes.openBoardLink.href, `index.html?projectId=${projectB.id}`);
    assert.equal(f.nodes.projectBaseInput.value, "main");
    assert.equal(f.calls.length, 2);
});

test("projects page connects a selected repository and opens its own board", async () => {
    const repo = { repositoryId: 303, fullName: "example/new", defaultBranch: "develop", archived: false };
    const f = browser(async (url, options) => {
        if (url === "/api/github/repositories") return { repositories: [repo] };
        if (url.endsWith("/branches")) return { branches: ["develop"] };
        if (url === "/api/projects" && options.method === "POST") return { project: projectB };
        throw new Error(`Unexpected request ${url}`);
    }, null, "projects");
    await tick();
    await f.nodes.loadReposButton.listeners.click();
    f.nodes.repositorySelect.value = "303";
    await f.nodes.repositorySelect.listeners.change();
    assert.equal(f.nodes.baseBranchInput.value, "develop");
    await f.nodes.connectRepoButton.listeners.click();
    const post = f.calls.find((call) => call.url === "/api/projects" && call.options.method === "POST");
    assert.deepEqual(JSON.parse(post.options.body), { repositoryId: 303, baseBranch: "develop" });
    assert.equal(f.nodes.openBoardLink.href, `index.html?projectId=${projectB.id}`);
});


test("board hides task details until opening the accessible task dialog", async () => {
    const item = task({ acceptanceCriteria: ["<b>Критерий</b>"], steps: ["Первый шаг"] });
    const f = browser(async () => ({ tasks: [item] }));
    await tick();
    const card = f.nodes.todo.children[0];
    assert.equal(card.children.length, 2);
    assert.equal(card.children[1].className, "task-assignee");
    assert.equal(f.nodes.taskDialog.open, false);
    assert.equal(f.nodes.connectionStatus.textContent, "");
    card.children[0].listeners.click();
    assert.equal(f.nodes.taskDialog.open, true);
    assert.equal(f.nodes.taskDialogTitle.textContent, item.title);
    const content = f.nodes.taskDialogContent;
    assert.equal(content.children.find((node) => node.className === "task-status").textContent, item.repository);
    assert.equal(content.children.find((node) => node.className === "task-branch").children[0].href, item.branchUrl);
    const details = content.children.find((node) => node.className === "task-details");
    assert.ok(details.children.some((node) => node.tag === "ul" && node.children[0].textContent === "<b>Критерий</b>"));
    assert.ok(details.children.some((node) => node.tag === "ol" && node.children[0].textContent === "Первый шаг"));
    f.nodes.closeTaskDialog.listeners.click();
    assert.equal(f.nodes.taskDialog.open, false);
});

test("task dialog shows an error and retry, then updates after successful retry", async () => {
    const f = browser(async (url, options) => options.method === "POST" ? { task: task() } : { tasks: [task({ state: "branch_error", error: { message: "Нет доступа" } })] });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    assert.equal(f.nodes.taskDialogContent.children.find((node) => node.className === "task-error").textContent, "Нет доступа");
    await f.nodes.taskDialogContent.children.at(-1).listeners.click();
    assert.equal(f.nodes.taskDialog.open, true);
    assert.ok(f.nodes.taskDialogContent.children.some((node) => node.textContent === "Ветка создана в GitHub"));
    await vm.runInContext(`selectProject("${projectB.id}")`, f.context);
    assert.equal(f.nodes.taskDialog.open, false);
});

test("repository search clears a hidden selection and prevents connecting the wrong repository", async () => {
    const repo = { repositoryId: 303, fullName: "example/books", defaultBranch: "main", archived: false };
    const f = browser(async (url) => {
        if (url === "/api/github/repositories") return { repositories: [repo] };
        if (url.endsWith("/branches")) return { branches: ["main"] };
        throw new Error(`Unexpected request ${url}`);
    }, null, "projects");
    await tick();
    await f.nodes.loadReposButton.listeners.click();
    f.nodes.repositorySelect.value = "303";
    await f.nodes.repositorySelect.listeners.change();
    assert.equal(f.nodes.connectRepoButton.disabled, false);
    f.nodes.repoSearch.value = "habits";
    f.nodes.repoSearch.listeners.input();
    assert.equal(f.nodes.repositorySelect.value, "");
    assert.equal(f.nodes.connectRepoButton.disabled, true);
    assert.equal(f.nodes.baseBranchInput.value, "");
    assert.equal(f.nodes.repositoryBranches.children.length, 0);
    await f.nodes.connectRepoButton.listeners.click();
    assert.equal(f.calls.some((call) => call.options.method === "POST"), false);
});

const descendants = (node) => [node, ...node.children.flatMap(descendants)];

test("draft opens questions, blocks empty answers and only confirms explicit reviewed values", async () => {
    let confirmBody;
    const draft = task({ branch: null, branchUrl: null, draftVersion: 1, state: "clarification_required", draftRevision: 1, input: "Исходный запрос", questions: ["По префиксу или подстроке?"] });
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (options.method !== "POST") return { tasks: [] };
        if (url.endsWith("/confirm")) { confirmBody = JSON.parse(options.body); return { task: task({ ...draft, ...confirmBody, branch: "feat/task-id", state: "branch_created" }) }; }
        return { task: draft };
    });
    await tick();
    f.nodes.taskInput.value = "Исходный запрос";
    await f.nodes.addTaskButton.listeners.click();
    assert.equal(f.nodes.taskDialog.open, true);
    let nodes = descendants(f.nodes.taskDialogContent);
    const confirm = nodes.find((node) => node.className === "confirm-task");
    await confirm.listeners.click();
    assert.equal(confirmBody, undefined);
    assert.ok(nodes.some((node) => node.textContent === "Заполните название, описание и ответы на все вопросы."));
    for (const [key, value] of [["title", "Новое название"], ["description", "Проверенное описание"], ["answers", "По подстроке"]]) {
        const input = nodes.find((node) => node.dataset.editor === key);
        input.value = value;
        input.listeners.input();
    }
    await confirm.listeners.click();
    assert.deepEqual(confirmBody, { title: "Новое название", description: "Проверенное описание", answers: ["По подстроке"], draftRevision: 1 });
    assert.ok(descendants(f.nodes.taskDialogContent).some((node) => node.textContent === "Ветка создана в GitHub"));
});

test("AI failure leaves editable manual draft, and failed confirmation preserves typed values", async () => {
    const draft = task({ branch: null, branchUrl: null, draftVersion: 1, state: "generation_error", input: "Исходный текст", questions: [], error: { message: "Нет модели" } });
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (options.method === "POST") throw new Error("Network lost");
        return { tasks: [draft] };
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    let nodes = descendants(f.nodes.taskDialogContent);
    const input = nodes.find((node) => node.dataset.editor === "description");
    input.value = "Мой текст <script>";
    input.listeners.input();
    await nodes.find((node) => node.className === "confirm-task").listeners.click();
    nodes = descendants(f.nodes.taskDialogContent);
    assert.equal(nodes.find((node) => node.dataset.editor === "description").value, "Мой текст <script>");
    assert.ok(nodes.some((node) => node.textContent?.startsWith("Нет ответа сервера.")));
    assert.equal(f.nodes.addTaskButton.disabled, false);
});

test("shared board polls other-client changes and preserves an open editor", async () => {
    let tasks = [task()];
    const f = browser(async () => ({ tasks }));
    await tick();
    tasks = [task({ column: "review" })];
    await f.intervals[0]();
    assert.equal(f.nodes.review.children.length, 1);
    f.nodes.taskDialog.open = true;
    tasks = [];
    const count = f.calls.length;
    await f.intervals[0]();
    assert.equal(f.calls.length, count);
    assert.equal(f.nodes.review.children.length, 1);
    f.nodes.taskDialog.open = false;
    await f.intervals[0]();
    assert.equal(f.nodes.review.children.length, 0);
    assert.equal(f.calls.filter((call) => call.options.method === "POST").length, 0);
});

test("a late poll cannot overwrite the editor opened while the request was pending", async () => {
    let release;
    let pending = false;
    const f = browser(async () => {
        if (pending) return new Promise((resolve) => { release = resolve; });
        return { tasks: [task()] };
    });
    await tick();
    pending = true;
    const request = f.intervals[0]();
    await tick();
    f.nodes.taskDialog.open = true;
    release({ tasks: [] });
    await request;
    assert.equal(f.nodes.todo.children.length, 1);
    assert.equal(f.nodes.taskDialog.open, true);
});

test("task details show the saved type and assignee, including unassigned legacy cards", async () => {
    let tasks = [task({ type: "tests", assigneeId: "qwen" })];
    const f = browser(async (url) => url === "/api/employees" ? [{ id: "qwen", name: "Qwen Code Agent", role: "AI Assistant" }] : { tasks });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    let text = descendants(f.nodes.taskDialogContent).map((node) => node.textContent);
    assert.ok(text.includes("Тип задачи: Тесты"));
    assert.ok(text.includes("Исполнитель: Qwen Code Agent"));
    assert.ok(!descendants(f.nodes.todo).some((node) => node.textContent === "Исполнитель: Qwen Code Agent"));
    tasks = [task()];
    await vm.runInContext("refreshBoard()", f.context);
    text = descendants(f.nodes.taskDialogContent).map((node) => node.textContent);
    assert.ok(text.includes("Тип задачи: Не указан"));
    assert.ok(text.includes("Исполнитель: Не назначен"));
});

test("confirmed task editor saves title, description and a changed assignee", async () => {
    let mutation;
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [{ id: "sofia", name: "София", role: "Разработчик" }];
        if (options.method === "PATCH") {
            mutation = { url, body: JSON.parse(options.body) };
            return { task: task(mutation.body) };
        }
        return { tasks: [task()] };
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    const edit = f.nodes.taskDialogContent.children.find((node) => node.textContent === "Редактировать карточку");
    assert.ok(edit);
    edit.listeners.click();

    const details = f.nodes.taskDialogContent.children.find((node) => node.className === "task-details");
    const title = details.children.find((node) => node.tag === "label" && node.textContent === "Название").children[0];
    const description = details.children.find((node) => node.tag === "label" && node.textContent === "Описание").children[0];
    const assignee = details.children.find((node) => node.tag === "label" && node.textContent === "Исполнитель").children[0];
    title.value = "Переименованная задача";
    title.listeners.input();
    description.value = "Обновлённое описание";
    description.listeners.input();
    assignee.value = "sofia";
    assignee.listeners.change();
    const save = details.children.find((node) => node.className === "task-edit-actions").children[0];
    await save.listeners.click();

    assert.equal(mutation.url, "/api/tasks/task-1");
    assert.deepEqual(mutation.body, { title: "Переименованная задача", description: "Обновлённое описание", assigneeId: "sofia", expectedRevision: 0 });
    assert.equal(f.nodes.taskDialogTitle.textContent, "Переименованная задача");
    assert.ok(f.nodes.taskDialogContent.children.some((node) => node.textContent === "Исполнитель: София"));
});

test("an employee loaded after the dialog opens replaces the ID with a safe name", async () => {
    let release;
    const f = browser(async (url) => url === "/api/employees" ? new Promise((resolve) => { release = resolve; }) : { tasks: [task({ type: "docs", assigneeId: "person" })] });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    assert.ok(descendants(f.nodes.taskDialogContent).some((node) => node.textContent === "Исполнитель: person"));
    release([{ id: "person", name: "<img src=x onerror=alert(1)>", role: "Developer" }]);
    await tick();
    assert.ok(descendants(f.nodes.taskDialogContent).some((node) => node.textContent === "Исполнитель: <img src=x onerror=alert(1)>"));
});

test("grilling sends answers to clarify, replaces the current round and keeps confirmation separate", async () => {
    const draft = task({ branch: null, branchUrl: null, draftVersion: 1, grillingVersion: 1, grillingReady: false, state: "clarification_required", draftRevision: 1, questions: ["Первый вопрос?"] });
    const next = { ...draft, draftRevision: 3, questions: ["Следующий вопрос?"] };
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (url.endsWith("/clarify")) return { task: next };
        if (options.method === "POST") return { task: draft };
        return { tasks: [] };
    });
    await tick();
    f.nodes.taskInput.value = "Новая задача";
    await f.nodes.addTaskButton.listeners.click();
    const create = f.calls.find((call) => call.url === "/api/tasks" && call.options.method === "POST");
    assert.equal(JSON.parse(create.options.body).grilling, true);
    let nodes = descendants(f.nodes.taskDialogContent);
    const answer = nodes.find((node) => node.dataset.editor === "answers");
    answer.value = "Согласованное поведение";
    answer.listeners.input();
    await nodes.find((node) => node.className === "confirm-task").listeners.click();
    assert.ok(f.calls.some((call) => call.url.endsWith("/clarify")));
    assert.equal(f.calls.some((call) => call.url.endsWith("/confirm")), false);
    nodes = descendants(f.nodes.taskDialogContent);
    assert.equal(nodes.find((node) => node.dataset.editor === "answers").value, "");
    assert.ok(nodes.some((node) => node.textContent === "Следующий вопрос?"));
});

test("interview validates a batch, retains its draft and browses submitted rounds read-only", async () => {
    const draft = task({ branch: null, branchUrl: null, grillingVersion: 1, grillingRounds: 1, draftRevision: 3, state: "clarification_required", questions: ["Новый вопрос?"], clarifications: [{ question: "Прежний вопрос?", answer: "Сохранённый ответ", round: 1 }] });
    const f = browser(async (url) => url === "/api/employees" ? [] : { tasks: [draft] });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    let nodes = descendants(f.nodes.taskDialogContent);
    await nodes.find((node) => node.className === "confirm-task").listeners.click();
    assert.ok(nodes.some((node) => node.textContent === "Ответьте на выделенные вопросы перед отправкой."));
    assert.equal(f.calls.some((call) => call.url.endsWith("/clarify")), false);
    const answer = nodes.find((node) => node.dataset.editor === "answers");
    answer.value = "Ещё не отправлено";
    answer.listeners.input();
    assert.equal(JSON.parse(f.storage.get(`task-manager.interview.v1:${draft.id}`)).answers[0], answer.value);
    nodes.find((node) => node.className === "interview-back").listeners.click();
    nodes = descendants(f.nodes.taskDialogContent);
    const history = nodes.find((node) => node.dataset.editor === "answers");
    assert.equal(history.readOnly, true);
    assert.equal(history.value, "Сохранённый ответ");
    await nodes.find((node) => node.className === "confirm-task").listeners.click();
    nodes = descendants(f.nodes.taskDialogContent);
    assert.equal(nodes.find((node) => node.dataset.editor === "answers").value, "Ещё не отправлено");
    assert.equal(f.calls.some((call) => call.options.method === "POST"), false);
});

test("interview review is separate and model errors retain retry and explicit manual confirmation", async () => {
    for (const state of ["draft_ready", "generation_error"]) {
        const input = state === "draft_ready" ? "Добавить вход по email и паролю" : "  форма входа ";
        const draft = task({ input, branch: null, branchUrl: null, grillingVersion: 1, grillingReady: state === "draft_ready", grillingRounds: 3, draftRevision: 7, state, questions: [] });
        const f = browser(async (url) => url === "/api/employees" ? [] : { tasks: [draft] });
        await tick();
        f.nodes.todo.children[0].children[0].listeners.click();
        const nodes = descendants(f.nodes.taskDialogContent);
        assert.equal(nodes.filter((node) => node.className === "confirm-task").length, 1);
        assert.equal(nodes.some((node) => node.dataset.editor === "answers"), false);
        assert.equal(nodes.some((node) => node.className === "interview-task"), false);
        const original = nodes.find((node) => node.className === "task-original-request");
        assert.equal(Boolean(original), state === "draft_ready");
        if (original) {
            assert.equal(original.tag, "details");
            assert.equal(Boolean(original.open), false);
            assert.equal(original.children[1].textContent, input);
        }
        if (state === "draft_ready") assert.equal(f.nodes.taskDialogTitle.textContent, "Проверьте информацию о задаче");
        else assert.ok(nodes.some((node) => node.textContent === "Повторить с ИИ"));
    }
});

test("branch preview uses the chosen type and confirmation sends only the editable slug", async () => {
    const draft = task({ id: "abcd1234-1234-4000-8000-123456789012", type: "tests", branch: null, branchUrl: null, branchNamingVersion: 1, branchSlug: "habit-history", draftRevision: 1, state: "draft_ready", questions: [] });
    let submitted;
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (url.endsWith("/confirm")) { submitted = JSON.parse(options.body); return { task: { ...draft, branch: "test/history-validation-abcd1234", state: "branch_created" } }; }
        return { tasks: [draft] };
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    let nodes = descendants(f.nodes.taskDialogContent);
    assert.ok(nodes.some((node) => node.textContent === "test/habit-history-abcd1234"));
    const slug = nodes.find((node) => node.dataset.editor === "branchSlug");
    slug.value = "../main";
    await nodes.find((node) => node.className === "confirm-task").listeners.click();
    assert.equal(submitted, undefined);
    slug.value = "history-validation";
    slug.listeners.input();
    assert.ok(nodes.some((node) => node.textContent === "test/history-validation-abcd1234"));
    await nodes.find((node) => node.className === "confirm-task").listeners.click();
    assert.equal(submitted.branchSlug, "history-validation");
    assert.equal(Object.hasOwn(submitted, "branch"), false);
});


test("stale editor preserves typed text until explicitly loading the latest card", async () => {
    let current = task({ editRevision: 0 });
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (options.method === "PATCH") {
            current = { ...current, title: "Сохранённая правка Карины", editRevision: 1 };
            return { __status: 409, error: { code: "task_changed", message: "Карточка изменена другой участницей" } };
        }
        return { tasks: [current] };
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    descendants(f.nodes.taskDialogContent).find((node) => node.textContent === "Редактировать карточку").listeners.click();
    let nodes = descendants(f.nodes.taskDialogContent);
    const title = nodes.find((node) => node.tag === "label" && node.textContent === "Название").children[0];
    title.value = "Несохранённый текст Софии";
    title.listeners.input();
    await nodes.find((node) => node.textContent === "Сохранить изменения").listeners.click();
    nodes = descendants(f.nodes.taskDialogContent);
    assert.equal(nodes.find((node) => node.tag === "label" && node.textContent === "Название").children[0].value, "Несохранённый текст Софии");
    assert.equal(nodes.find((node) => node.textContent === "Сохранить изменения").disabled, true);
    await nodes.find((node) => node.textContent === "Загрузить свежую версию").listeners.click();
    assert.equal(f.nodes.taskDialogTitle.textContent, "Сохранённая правка Карины");
    descendants(f.nodes.taskDialogContent).find((node) => node.textContent === "Редактировать карточку").listeners.click();
    assert.equal(descendants(f.nodes.taskDialogContent).find((node) => node.tag === "label" && node.textContent === "Название").children[0].value, "Сохранённая правка Карины");
});

test("planning editor previews without mutation and saves only after an explicit employee choice", async () => {
    let mutation;
    let previewBody;
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [{ id: "sofia", name: "София", role: "Backend" }];
        if (url.endsWith("/assignment-preview")) {
            previewBody = JSON.parse(options.body);
            return { recommendedId: "sofia", candidates: [{ employeeId: "sofia", name: "София", availableHours: 8, projectedHours: 3, capacity: 8, matchingTechnologies: ["Node.js"], eligible: true, reasons: [] }] };
        }
        if (options.method === "PATCH") { mutation = JSON.parse(options.body); return { task: task({ ...mutation, assigneeId: "sofia" }) }; }
        return { tasks: [task()] };
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    descendants(f.nodes.taskDialogContent).find((node) => node.textContent === "Редактировать карточку").listeners.click();
    let nodes = descendants(f.nodes.taskDialogContent);
    const hours = nodes.find((node) => node.tag === "label" && node.textContent === "Плановая оценка, ч.").children[0];
    hours.value = "3";
    hours.listeners.input();
    const backend = nodes.find((node) => node.type === "checkbox" && node.value === "backend");
    backend.checked = true;
    backend.listeners.change();
    const tech = nodes.find((node) => node.type === "checkbox" && node.value === "Node.js");
    tech.checked = true;
    tech.listeners.change();
    await nodes.find((node) => node.textContent === "Подобрать исполнителя").listeners.click();
    assert.equal(mutation, undefined);
    assert.equal(previewBody.estimatedHours, 3);
    assert.deepEqual(previewBody.requiredGroups, ["backend"]);
    nodes = descendants(f.nodes.taskDialogContent);
    nodes.find((node) => node.textContent === "Выбрать исполнителя").listeners.click();
    assert.equal(mutation, undefined);
    // Изменение оценки после выбора не превращает рекомендацию в ручной обход проверки.
    hours.value = "4";
    hours.listeners.input();
    await nodes.find((node) => node.textContent === "Сохранить изменения").listeners.click();
    assert.equal(mutation.assignmentMode, "recommended");
    assert.equal(mutation.assigneeId, "sofia");
    assert.equal(mutation.estimatedHours, 4);
    assert.deepEqual(mutation.requiredTechnologies, ["Node.js"]);
});

test("planning preview arriving after requirements change cannot populate stale candidates", async () => {
    let release;
    const f = browser(async (url) => {
        if (url === "/api/employees") return [];
        if (url.endsWith("/assignment-preview")) {
            await new Promise((resolve) => { release = resolve; });
            return { recommendedId: "sofia", candidates: [{ employeeId: "sofia", name: "София", availableHours: 5, projectedHours: 3, capacity: 8, matchingTechnologies: [], eligible: true, reasons: [] }] };
        }
        return { tasks: [task()] };
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    descendants(f.nodes.taskDialogContent).find((node) => node.textContent === "Редактировать карточку").listeners.click();
    let nodes = descendants(f.nodes.taskDialogContent);
    const pending = nodes.find((node) => node.textContent === "Подобрать исполнителя").listeners.click();
    await tick();
    const hours = nodes.find((node) => node.tag === "label" && node.textContent === "Плановая оценка, ч.").children[0];
    hours.value = "9";
    hours.listeners.input();
    release();
    await pending;
    nodes = descendants(f.nodes.taskDialogContent);
    assert.equal(nodes.some((node) => node.textContent === "Выбрать исполнителя"), false);
    assert.equal(nodes.find((node) => node.textContent === "Подобрать исполнителя").disabled, false);
});



test("work marks appear on kanban and details; moving never changes the mark or exposes its comment on board", async () => {
    let current = task({ workStatus: "impossible", workStatusComment: "<script>Причина</script>" });
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (options.method === "POST") { current = { ...current, column: JSON.parse(options.body).column }; return { task: current }; }
        return { tasks: [current] };
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    for (const column of ["todo", "progress", "done"]) {
        if (column !== "todo") {
            f.nodes[column].listeners.drop({ preventDefault() {}, dataTransfer: { getData: () => current.id } });
            await tick();
        }
        assert.ok(descendants(f.nodes[column]).some((node) => node.className === "task-work-status task-work-status--impossible" && node.textContent === "Приостановлено"));
        assert.ok(!descendants(f.nodes[column]).some((node) => node.textContent === current.workStatusComment));
        assert.ok(descendants(f.nodes.taskDialogContent).some((node) => node.textContent === current.workStatusComment));
    }
});

test("work mark editor requires a reason, retains failed input and resets comment on a different mark", async () => {
    let mutation;
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (options.method === "PATCH") { mutation = JSON.parse(options.body); return { __status: 409, error: { code: "task_changed", message: "Карточка изменилась" } }; }
        return { tasks: [task()] };
    });
    await tick();
    f.nodes.todo.children[0].children[0].listeners.click();
    descendants(f.nodes.taskDialogContent).find((node) => node.textContent === "Редактировать карточку").listeners.click();
    let nodes = descendants(f.nodes.taskDialogContent);
    const label = nodes.find((node) => node.tag === "label" && node.textContent === "Комментарий к отметке *");
    const comment = label.children[0];
    const select = nodes.find((node) => node.tag === "label" && node.textContent === "Отметка исполнителя").children[0];
    const save = nodes.find((node) => node.textContent === "Сохранить изменения");
    assert.equal(label.hidden, true);
    select.value = "clarification";
    select.listeners.change();
    assert.equal(label.hidden, false);
    assert.equal(comment.required, true);
    await save.listeners.click();
    assert.equal(mutation, undefined);
    comment.value = "Уточните формат ответа";
    comment.listeners.input();
    await save.listeners.click();
    assert.equal(mutation.workStatus, "clarification");
    assert.equal(mutation.workStatusComment, "Уточните формат ответа");
    nodes = descendants(f.nodes.taskDialogContent);
    assert.equal(nodes.find((node) => node.tag === "label" && node.textContent === "Комментарий к отметке *").children[0].value, "Уточните формат ответа");
    const newSelect = nodes.find((node) => node.tag === "label" && node.textContent === "Отметка исполнителя").children[0];
    newSelect.value = "completed";
    newSelect.listeners.change();
    assert.equal(nodes.find((node) => node.tag === "label" && node.textContent === "Комментарий к отметке *").hidden, true);
    assert.equal(nodes.find((node) => node.tag === "label" && node.textContent === "Комментарий к отметке *").children[0].value, "");
});


test("kanban and card details hide an empty work mark but the editor can clear it", async () => {
    let current = task();
    const f = browser(async (url) => url === "/api/employees" ? [] : { tasks: [current] });
    await tick();
    assert.equal(descendants(f.nodes.todo).some((node) => node.className?.includes("task-work-status")), false);
    current = task({ workStatus: "none" });
    await vm.runInContext("refreshBoard()", f.context);
    assert.equal(descendants(f.nodes.todo).some((node) => node.className?.includes("task-work-status")), false);
    f.nodes.todo.children[0].children[0].listeners.click();
    assert.equal(descendants(f.nodes.taskDialogContent).some((node) => node.className?.includes("task-work-status")), false);
    descendants(f.nodes.taskDialogContent).find((node) => node.textContent === "Редактировать карточку").listeners.click();
    const select = descendants(f.nodes.taskDialogContent).find((node) => node.tag === "label" && node.textContent === "Отметка исполнителя").children[0];
    assert.ok(select.children.some((option) => option.value === "none" && option.textContent === "Не выбрана"));
});


test("kanban cards have no transfer arrows and retain drag support", async () => {
    const f = browser(async (url) => url === "/api/employees" ? [] : { tasks: [task()] });
    await tick();
    const card = f.nodes.todo.children[0];
    assert.equal(card.draggable, true);
    assert.equal(typeof card.listeners.dragstart, "function");
    assert.equal(descendants(card).some((node) => ["←", "→"].includes(node.textContent) || node.className === "task-buttons"), false);
});

test("archiving removes the card from its column and restoring returns it to the same column", async () => {
    let card = task({ column: "review", title: "<b>Отложенная задача</b>" });
    const f = browser(async (url, options) => {
        if (url === "/api/employees") return [];
        if (url.endsWith("/archive")) {
            const body = JSON.parse(options.body);
            assert.equal(body.projectId, projectA.id);
            assert.equal(body.expectedRevision, card.editRevision || 0);
            card = { ...card, archivedAt: body.archived ? "2026-12-03T19:00:00.000Z" : null, editRevision: body.expectedRevision + 1 };
            return { task: card };
        }
        const archived = new URL(url, "http://localhost").searchParams.get("archived") === "true";
        return { tasks: Boolean(card.archivedAt) === archived ? [card] : [] };
    });
    await tick();
    f.nodes.review.children[0].children[0].listeners.click();
    await f.nodes.archiveTask.listeners.click();
    assert.equal(f.nodes.taskDialog.open, false);
    assert.equal(f.nodes.review.children.length, 0);
    await f.nodes.openTaskArchive.listeners.click();
    assert.equal(f.nodes.taskArchiveDialog.open, true);
    const nodes = descendants(f.nodes.taskArchiveList);
    assert.ok(nodes.some((node) => node.textContent === card.title));
    await nodes.find((node) => node.textContent === "Вернуть на доску").listeners.click();
    assert.equal(f.nodes.taskArchiveList.children.length, 0);
    assert.equal(f.nodes.review.children.length, 1);
    assert.equal(f.nodes.todo.children.length, 0);
});
