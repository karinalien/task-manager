const { createWindowLimit, singleGeneration } = require("./lib/request-limits");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { loadConfig, validateGitHub } = require("./lib/config");
const { GitHubClient } = require("./lib/github");
const { createLlm } = require("./lib/llm");
const { TaskStore } = require("./lib/store");
const { TaskService } = require("./lib/tasks");
const { PullRequestService } = require("./lib/pull-requests");
const { CodeReviewService } = require("./lib/code-review-service");
const { ProjectService } = require("./lib/projects");
const { SprintService } = require("./lib/sprints");
const { AppError, publicError } = require("./lib/errors");
const { readJson, readRaw } = require("./lib/http-json");
const { createAuth, sofiaUsername, hashPattern, matchesSofiaPassword } = require("./lib/auth");
const { openDatabase } = require("./lib/database");
const { Workspace } = require("./lib/workspace");
const { workloads, assignmentPreview, validateRecommended } = require("./lib/planning");
const { decompositionInput, validateDecomposition } = require("./lib/decomposition");
const { TestAssistant } = require("./lib/test-assistant");

const assets = new Map([
    ["/", ["index.html", "text/html; charset=utf-8"]],
    ["/index.html", ["index.html", "text/html; charset=utf-8"]],
    ["/projects.html", ["projects.html", "text/html; charset=utf-8"]],
    ["/projects.js", ["projects.js", "text/javascript; charset=utf-8"]],
    ["/script.js", ["script.js", "text/javascript; charset=utf-8"]],
    ["/style.css", ["style.css", "text/css; charset=utf-8"]]
]);
for (const route of ["/team", "/events", "/profile", "/login"]) assets.set(route, ["public/index.html", "text/html; charset=utf-8"]);
assets.set("/js/task-work-status.js", ["public/js/task-work-status.js", "text/javascript; charset=utf-8"]);
assets.set("/js/employee-options.js", ["public/js/employee-options.js", "text/javascript; charset=utf-8"]);
assets.set("/js/decomposition-draft.js", ["public/js/decomposition-draft.js", "text/javascript; charset=utf-8"]);
assets.set("/js/task-decomposition.js", ["public/js/task-decomposition.js", "text/javascript; charset=utf-8"]);
assets.set("/js/sprint-plan.js", ["public/js/sprint-plan.js", "text/javascript; charset=utf-8"]);
assets.set("/js/sprint-editor.js", ["public/js/sprint-editor.js", "text/javascript; charset=utf-8"]);
assets.set("/js/test-assistant.js", ["public/js/test-assistant.js", "text/javascript; charset=utf-8"]);
assets.set("/js/app.js", ["public/js/app.js", "text/javascript; charset=utf-8"]);
assets.set("/css/style.css", ["public/css/style.css", "text/css; charset=utf-8"]);

async function createApp({ config = loadConfig(), github = new GitHubClient(config.github), generate = createLlm(config.llm), store, sofiaGithub } = {}) {
    const authReady = config.auth?.username && config.auth?.password && (config.auth?.secret || "").length >= 32;
    if (config.sharedOrigin && !authReady) {
        throw new AppError(500, "shared_configuration", "Для общей доски требуется полностью настроенный вход.");
    }
    const privateInstallation = config.github.sofiaInstallationId;
    const privateHash = config.auth?.sofiaPasswordHash;
    const privateConfig = { ...config.github, installationId: privateInstallation, repositoryOwner: sofiaUsername };
    if (privateInstallation || privateHash) {
        const installationId = Number(privateInstallation);
        if (!authReady || !hashPattern.test(privateHash || "") ||
            config.auth.username.toLowerCase() === sofiaUsername.toLowerCase() ||
            !/^\d+$/.test(privateInstallation || "") || !Number.isSafeInteger(installationId) || installationId <= 0 ||
            installationId === Number(config.github.installationId)) {
            throw new AppError(500, "sofia_configuration", "Для входа Софии нужны отдельная установка GitHub App, хеш пароля и полностью настроенный основной вход.");
        }
        validateGitHub(privateConfig);
        validateGitHub(config.github);
        if (await matchesSofiaPassword(config.auth.password, privateHash)) {
            throw new AppError(500, "sofia_configuration", "Для Софии нужен пароль, отличный от основного.");
        }
    }
    store = store || await new TaskStore(config.dataDir).open();
    const closeLlm = generate.close?.bind(generate);
    generate = singleGeneration(generate, config.llm.endpoints?.length || 1);
    const loginLimit = createWindowLimit(30, 60_000);
    const auth = createAuth({ ...config.auth, secure: Boolean(config.sharedOrigin) });
    let database;
    let workspace;
    let primary;
    let secondary;

    function board(id, client, githubConfig) {
        const scopedStore = store.forWorkspace(id);
        const projects = new ProjectService(scopedStore, client);
        const tasks = new TaskService(scopedStore, client, generate, projects);
        const pullRequests = new PullRequestService(tasks, projects);
        const sprints = new SprintService(scopedStore, projects, () => workspace.employees());
        const codeReview = new CodeReviewService({ tasks, projects, generate, database, workspace, store: scopedStore });
        const testAssistant = new TestAssistant(tasks, projects, generate);
        return { store: scopedStore, projects, tasks, pullRequests, sprints, codeReview, testAssistant, githubConfig };
    }
    try {
        database = openDatabase(path.join(config.dataDir, "task-manager.sqlite"));
        workspace = new Workspace(database, store);
        primary = board("main", github, config.github);
        secondary = privateInstallation ? board("sofia", sofiaGithub || new GitHubClient(privateConfig), privateConfig) : null;
        await primary.tasks.recover();
        if (secondary) await secondary.tasks.recover();
    } catch (error) {
        database?.close();
        await store.close();
        closeLlm?.();
        throw error;
    }
    const json = (response, status, body) => {
        response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(body));
    };
    const server = http.createServer(async (request, response) => {
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' https: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
        try {
            const port = server.address()?.port;
            const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
            if (config.sharedOrigin) allowedHosts.push(new URL(config.sharedOrigin).host);
            if (!allowedHosts.includes(request.headers.host)) throw new AppError(403, "host", "Недопустимый Host.");
            const origin = config.sharedOrigin || `http://${request.headers.host}`;
            const url = new URL(request.url, origin);
            if (url.origin !== origin) throw new AppError(403, "host", "Недопустимый адрес запроса.");
            const route = url.pathname;
            const mutation = ["POST", "PATCH", "DELETE"].includes(request.method);
            if (route !== "/api/webhooks/github" && mutation &&
                ((config.sharedOrigin && request.headers.origin !== origin) || (request.headers.origin && request.headers.origin !== origin) || ["cross-site", "same-site"].includes(request.headers["sec-fetch-site"]))) {
                throw new AppError(403, "origin", "Операция разрешена только со страницы приложения.");
            }
            if (request.method === "POST" && route === "/api/webhooks/github") {
                const result = workspace.webhook(await readRaw(request), request.headers, config.webhookSecret, privateInstallation);
                json(response, result.duplicate ? 200 : 202, { ok: true, ...(result.duplicate ? { duplicate: true } : {}) });
                if (!result.duplicate && result.event) {
                    const target = result.event.privateWorkspace ? secondary : primary;
                    target.codeReview.runInBackground(result.event);
                }
                return;
            }
            if (request.method === "GET" && route === "/api/health") {
                json(response, 200, { ok: true });
                return;
            }
            if (request.method === "GET" && route === "/api/auth/status") {
                const status = auth.status(request);
                json(response, 200, { ...status, ...(secondary && status.username === sofiaUsername ? { privateWorkspace: true } : {}) });
                return;
            }
            if (request.method === "POST" && ["/api/auth/login", "/api/auth/logout"].includes(route)) {
                if (route === "/api/auth/login" && !loginLimit()) {
                    response.setHeader("Retry-After", "60");
                    throw new AppError(429, "login_limit", "Слишком много попыток входа. Подождите минуту.");
                }
                if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") throw new AppError(415, "content_type", "Используйте application/json.");
                const body = await readJson(request, 16_384);
                if (!body || typeof body !== "object" || Array.isArray(body)) throw new AppError(400, "body", "Ожидался объект.");
                response.setHeader("Set-Cookie", route.endsWith("/login") ? await auth.login(body) : auth.logout());
                json(response, 200, { ok: true });
                return;
            }
            const username = route.startsWith("/api/") ? auth.require(request) : null;
            const privateBoard = Boolean(secondary && username === sofiaUsername);
            const { store: scopedStore, tasks, projects, pullRequests, sprints, codeReview, testAssistant, githubConfig } = privateBoard ? secondary : primary;
            if (request.method === "GET" && assets.has(route)) {
                const [file, type] = assets.get(route);
                const content = await fs.readFile(path.join(config.root, file));
                response.writeHead(200, { "Content-Type": type });
                response.end(content);
                return;
            }
            if (request.method === "GET" && route === "/api/status") {
                let configurationError = null;
                try { validateGitHub(githubConfig); } catch (error) { configurationError = publicError(error); }
                json(response, 200, {
                    installationUrl: /^\d+$/.test(githubConfig.installationId) ? `https://github.com/settings/installations/${githubConfig.installationId}` : null,
                    hasLegacyTasks: scopedStore.list({ includeArchived: true }).some((task) => !task.projectId),
                    configured: !configurationError,
                    error: configurationError
                });
                return;
            }
            if (request.method === "GET" && route === "/api/workloads") {
                json(response, 200, { workloads: workloads(workspace.employees(), scopedStore.list()) });
                return;
            }
            if (request.method === "GET" && route === "/api/employees") {
                json(response, 200, workspace.employees());
                return;
            }
            const employeeAvatar = route.match(/^\/api\/employees\/([a-z\d-]+)\/avatar$/i);
            if (request.method === "GET" && employeeAvatar) {
                const avatar = workspace.avatar(employeeAvatar[1]);
                response.writeHead(200, { "Content-Type": avatar.content_type, "Content-Length": avatar.data.length, "Content-Disposition": "inline" });
                response.end(avatar.data);
                return;
            }
            const employee = route.match(/^\/api\/employees\/([a-z\d-]+)$/i);
            if (request.method === "GET" && employee) {
                json(response, 200, workspace.employee(employee[1]));
                return;
            }
            if (request.method === "GET" && ["/api/profile", "/api/events"].includes(route)) {
                const projectId = url.searchParams.get("projectId");
                if (projectId) projects.find(projectId);
                if (route === "/api/events") {
                    if (!projectId) throw new AppError(400, "project_required", "Выберите проект для просмотра событий.");
                    json(response, 200, workspace.events(projectId));
                } else {
                    const selected = username ? workspace.employees().find((item) => item.id === (privateBoard ? "sofia" : username)) : null;
                    const assigned = selected ? scopedStore.list().filter((task) => task.assigneeId === selected.id && (!projectId || task.projectId === projectId)) : [];
                    json(response, 200, selected ? { ...selected, stats: { in_progress: assigned.filter((task) => task.column === "progress").length, in_review: assigned.filter((task) => task.column === "review").length } } : { username, employee: null });
                }
                return;
            }
            if (request.method === "POST" && route === "/api/ai/decompose") {
                if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") throw new AppError(415, "content_type", "Используйте application/json.");
                const { projectId, prompt } = decompositionInput(await readJson(request, 32768));
                if (projects.find(projectId).archived) throw new AppError(409, "project_archived", "Выберите действующий проект.");
                const result = validateDecomposition(await generate(prompt, { decomposition: true }), prompt);
                json(response, 200, result);
                return;
            }
            if (request.method === "POST" && route === "/api/ai/generate-task") {
                if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") throw new AppError(415, "content_type", "Используйте application/json.");
                const body = await readJson(request, 16_384);
                if (typeof body?.prompt !== "string" || body.prompt.trim().length < 5 || body.prompt.length > 500) throw new AppError(400, "prompt", "Опишите задачу: от 5 до 500 символов.");
                if (body.projectId) projects.find(body.projectId);
                const { validateDraft } = require("./lib/task-draft");
                const spec = validateDraft(await generate(body.prompt, { repository: body.projectId ? projects.find(body.projectId).fullName : null }));
                json(response, 200, spec);
                return;
            }
            if (request.method === "GET" && route === "/api/tasks") {
                const projectId = url.searchParams.get("projectId");
                if (!projectId) throw new AppError(400, "project_required", "Выберите проект для просмотра задач.");
                json(response, 200, { tasks: tasks.list(projectId, { archived: url.searchParams.get("archived") === "true" }) });
                return;
            }
            if (request.method === "POST" && ["/api/sprints/plan-preview", "/api/sprints/plan"].includes(route)) {
                if ((request.headers.origin && request.headers.origin !== origin) ||
                    ["cross-site", "same-site"].includes(request.headers["sec-fetch-site"])) {
                    throw new AppError(403, "origin", "Операция разрешена только со страницы приложения.");
                }
                if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
                    throw new AppError(415, "content_type", "Используйте application/json.");
                }
                const body = await readJson(request, 65_536);
                if (!body || typeof body !== "object" || Array.isArray(body)) throw new AppError(400, "body", "Ожидался JSON-объект.");
                if (route === "/api/sprints/plan-preview") json(response, 200, sprints.previewPlan(body));
                else {
                    const { taskIds, created } = await sprints.savePlan(body);
                    json(response, created ? 201 : 200, { taskIds });
                }
                return;
            }
            const sprintUpdate = route.match(/^\/api\/sprints\/([a-f\d-]{36})$/i);
            const sprintBacklog = route.match(/^\/api\/sprints\/([a-f\d-]{36})\/backlog$/i);
            if (request.method === "GET" && route === "/api/sprints") {
                json(response, 200, { sprints: sprints.list(url.searchParams.get("projectId")) });
                return;
            }
            if ((request.method === "POST" && (route === "/api/sprints" || sprintBacklog)) || (request.method === "PATCH" && sprintUpdate)) {
                if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") throw new AppError(415, "content_type", "Используйте application/json.");
                const body = await readJson(request, 65_536);
                if (sprintBacklog) {
                    if (typeof body?.projectId !== "string" || !body.projectId) throw new AppError(400, "project_required", "Выберите проект.");
                    const result = await tasks.serial(() => sprints.moveToBacklog(body.projectId, sprintBacklog[1], body.sprintRevision));
                    json(response, 200, result);
                } else {
                    const { sprint, created } = await sprints.save(body, sprintUpdate?.[1]);
                    json(response, created ? 201 : 200, { sprint });
                }
                return;
            }
            if (request.method === "GET" && route === "/api/projects") {
                json(response, 200, { projects: projects.list() });
                return;
            }
            if (request.method === "GET" && route === "/api/github/repositories") {
                json(response, 200, { repositories: await projects.catalog((url.searchParams.get("search") || "").slice(0, 200)) });
                return;
            }
            const branchList = route.match(/^\/api\/github\/repositories\/(\d+)\/branches$/);
            if (request.method === "GET" && branchList) {
                json(response, 200, { branches: await projects.branches(Number(branchList[1])) });
                return;
            }
            const projectUpdate = route.match(/^\/api\/projects\/([a-f\d-]{36})$/i);
            const confirm = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/confirm$/i);
            const clarify = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/clarify$/i);
            const retry = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/branch\/retry$/i);
            const move = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/column$/i);
            const archive = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/archive$/i);
            const pullRequestRetry = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/pull-request\/retry$/i);
            const reviewRetry = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/review\/retry$/i);
            const planningPreview = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/assignment-preview$/i);
            const testAction = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/test-assistant\/(preview|decide)$/i);
            const testProposal = route.match(/^\/api\/tasks\/([a-f\d-]{36})\/test-assistant\/proposal$/i);
            if (request.method === "GET" && testProposal) {
                json(response, 200, { proposal: await testAssistant.current(testProposal[1], url.searchParams.get("projectId")) });
                return;
            }
            const taskUpdate = route.match(/^\/api\/tasks\/([a-f\d-]{36})$/i);
            const projectMutation = request.method === "POST" && ["/api/projects", "/api/github/repositories/resolve"].includes(route);
            const employeeMutation = (request.method === "POST" && route === "/api/employees") || (request.method === "PATCH" && employee);
            if ((request.method === "POST" && (planningPreview || testAction)) || employeeMutation || (request.method === "POST" && (route === "/api/tasks" || confirm || clarify || retry || move || archive || pullRequestRetry || reviewRetry || projectMutation)) ||
                (request.method === "PATCH" && (projectUpdate || taskUpdate))) {
                if ((request.headers.origin && request.headers.origin !== origin) ||
                    ["cross-site", "same-site"].includes(request.headers["sec-fetch-site"])) {
                    throw new AppError(403, "origin", "Операция разрешена только со страницы приложения.");
                }
                if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
                    throw new AppError(415, "content_type", "Используйте Content-Type: application/json.");
                }
                const body = await readJson(request, employeeMutation ? 196_608 : 16_384);
                if (!body || typeof body !== "object" || Array.isArray(body)) throw new AppError(400, "body", "Ожидался JSON-объект.");
                if (testAction) {
                    const [, taskId, operation] = testAction;
                    const result = operation.toLowerCase() === "preview" ? await testAssistant.preview(taskId, body) : await testAssistant.decide(taskId, body);
                    json(response, 200, result);
                    return;
                }
                if (planningPreview) {
                    const task = tasks.findActive(planningPreview[1]);
                    if (!body.projectId || task.projectId !== body.projectId) throw new AppError(400, "task_project", "Задача не принадлежит выбранному проекту.");
                    const project = projects.find(body.projectId);
                    if (project.archived || (!task.branch && !task.confirmedAt)) throw new AppError(409, "task_planning", "Подбор доступен подтверждённым задачам активного проекта.");
                    if (body.expectedRevision !== (task.editRevision || 0)) throw new AppError(409, "task_changed", "Карточка изменилась. Загрузите свежую версию.");
                    const scope = sprints.planningScope(task, body);
                    json(response, 200, assignmentPreview(task, body, workspace.employees(), scope.tasks, scope));
                    return;
                }
                if (employeeMutation) {
                    if (privateBoard && employee?.[1] !== "sofia") {
                        throw new AppError(403, "employee_access", "Из личного аккаунта можно редактировать только свой профиль.");
                    }
                    if (request.method === "POST") json(response, 201, { employee: workspace.createEmployee(body) });
                    else json(response, 200, { employee: workspace.updateEmployee(employee[1], body) });
                    return;
                }
                if (projectMutation || projectUpdate) {
                    if (route === "/api/github/repositories/resolve") json(response, 200, { repository: await projects.resolve(body.url) });
                    else if (projectUpdate) json(response, 200, { project: await projects.update(projectUpdate[1], body) });
                    else json(response, 200, { project: await projects.connect(body) });
                    return;
                }
                let task;
                if (taskUpdate) {
                    if (Object.hasOwn(body, "assigneeId") && body.assigneeId !== null) {
                        if (typeof body.assigneeId !== "string") throw new AppError(400, "task_assignee", "Укажите исполнителя из списка сотрудников или снимите назначение.");
                        workspace.employee(body.assigneeId);
                    }
                    const { sprintId, sprintRevision, ...patch } = body;
                    const sprintContext = { sprintId, sprintRevision };
                    if ((sprintId !== undefined || sprintRevision !== undefined) && patch.assignmentMode !== "recommended") {
                        throw new AppError(400, "assignment_mode", "Подбор для спринта требует подтверждения рекомендации.");
                    }
                    task = await tasks.update(taskUpdate[1], patch, {
                        validateAssignment: (candidate, document) => {
                            if (projects.find(candidate.projectId).archived) {
                                throw new AppError(409, "project_archived", "Проект отключён.");
                            }
                            const scope = sprints.planningScope(candidate, sprintContext, document);
                            validateRecommended(candidate, workspace.employees(), scope.tasks, scope);
                        }
                    });
                } else if (archive) task = await tasks.setArchived(archive[1], body);
                else if (clarify) task = await tasks.clarify(clarify[1], body);
                else if (confirm) task = await tasks.confirm(confirm[1], body);
                else if (retry) task = await tasks.retry(retry[1]);
                else if (pullRequestRetry) task = await pullRequests.retry(pullRequestRetry[1]);
                else if (reviewRetry) {
                    await codeReview.retryTask(reviewRetry[1]);
                    task = tasks.find(reviewRetry[1]);
                }
                else if (move && body.column === "review") task = await pullRequests.moveToReview(move[1]);
                else if (move) task = await tasks.move(move[1], body.column);
                else {
                    if (body.assigneeId != null) workspace.employee(body.assigneeId);
                    task = await tasks.create(body);
                }
                const assignmentWarnings = taskUpdate && body.sprintId === undefined && task.assigneeId ? assignmentPreview(task, {}, workspace.employees(), scopedStore.list()).candidates.find((candidate) => candidate.employeeId === task.assigneeId)?.reasons || [] : [];
                json(response, 200, { task, ...(assignmentWarnings.length ? { assignmentWarnings } : {}) });
                return;
            }
            throw new AppError(request.method === "GET" ? 404 : 405, "route", "Ресурс или метод недоступен.");
        } catch (error) {
            json(response, error instanceof AppError ? error.status : 500, { error: publicError(error) });
        }
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    const close = async () => {
        if (server.listening) {
            await new Promise((resolve) => {
                server.close(resolve);
                server.closeIdleConnections();
            });
        }
        const boards = secondary ? [primary, secondary] : [primary];
        await Promise.all(boards.flatMap(({ tasks, projects }) => [tasks.queue, projects.queue]));
        await Promise.all(boards.map(({ codeReview }) => codeReview.close()));
        closeLlm?.();
        await store.close();
        database.close();
    };
    return { server, tasks: primary.tasks, projects: primary.projects, store, codeReview: primary.codeReview, close };
}

async function main() {
    const config = loadConfig();
    const app = await createApp({ config });
    app.server.once("error", async (error) => {
        console.error(error.code === "EADDRINUSE" ? "Порт занят. Остановите другой сервер или измените PORT в .env." : "Не удалось запустить HTTP-сервер.");
        await app.close();
        process.exitCode = 1;
    });
    app.server.listen(config.port, "127.0.0.1", () => {
        console.log(`Task Manager: ${config.sharedOrigin || `http://127.0.0.1:${app.server.address().port}`}`);
    });
    let closing = false;
    const stop = async () => {
        if (closing) return;
        closing = true;
        await app.close();
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
}

if (require.main === module) {
    main().catch((error) => {
        console.error(publicError(error).message);
        process.exitCode = 1;
    });
}

module.exports = { createApp };
