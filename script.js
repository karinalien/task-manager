const byId = (id) => document.getElementById(id);
const taskInput = byId("taskInput");
const addTaskButton = byId("addTaskButton");
const taskComposer = byId("taskComposer");
const toggleTaskComposer = byId("toggleTaskComposer");
const connectionStatus = byId("connectionStatus");
const feedback = byId("feedback");
const columns = ["backlog", "todo", "progress", "review", "done"];
const columnNames = { backlog: "Backlog", todo: "To Do", progress: "In Progress", review: "Review", done: "Done" };
const archiveDialog = byId("taskArchiveDialog");
const branchPrefixes = { feature: "feat", fix: "fix", tests: "test", docs: "docs" };
const taskTypeLabels = { feature: "Новая функция", fix: "Исправление", tests: "Тесты", docs: "Документация" };
const draftPrefix = "task-manager.pending-create.v2:";
const stateLabels = { backlog_ready: "Карточка сохранена", draft_ready: "Черновик — проверьте перед созданием ветки", clarification_required: "Нужны ответы на уточняющие вопросы", generating: "Подготовка черновика не завершена", generation_error: "ИИ недоступен или вернул ошибку — можно заполнить вручную", branch_pending: "Создание ветки не завершено", branch_error: "Ошибка создания ветки", branch_created: "Ветка создана в GitHub" };
let configured = false;
let busy = false;
let projects = [];
let activeProjectId = "";
let boardTasks = [];
let boardVersion = 0;
let openTaskId = null;
let archiveView;
let employees = [];
const editorDrafts = new Map();
const interviewPages = new Map();
const confirmedEditorDrafts = new Map();
const taskActionErrors = new Map();

async function loadEmployees() {
    const result = await api("/api/employees");
    if (!Array.isArray(result)) return;
    employees = result;
    const select = byId("assigneeSelect");
    for (const employee of employees) {
        const option = element("option", "", `${employee.name} — ${employee.role}`);
        option.value = employee.id;
        select.appendChild(option);
    }
    renderBoard();
    if (byId("taskDialog").open) renderTaskDetails();
}

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

async function api(url, options = {}) {
    let response;
    const loadingProposal = url.includes("/test-assistant/proposal?");
    const aiPreview = loadingProposal || url === "/api/ai/decompose" || url.endsWith("/test-assistant/preview");
    // One draft call (configured up to 600s), optional naming (up to 45s), and repository checks.
    const generating = loadingProposal || (options.method === "POST" &&
        (url === "/api/tasks" || aiPreview || /\/(?:clarify|branch\/retry|review\/retry)$/.test(url)));
    try {
        response = await fetch(url, { ...options, headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(generating ? 720_000 : 240_000) });
    } catch { throw new Error(aiPreview ? "Нет ответа сервера. Попробуйте ещё раз." : "Нет ответа сервера. Обновите доску перед повтором: операция могла завершиться."); }
    let data;
    try { data = await response.json(); } catch { throw new Error(aiPreview ? "Сервер вернул непонятный ответ. Попробуйте ещё раз." : "Сервер вернул непонятный ответ. Обновите доску."); }
    if (response.status === 401) location.assign("/login");
    if (!response.ok) {
        const error = new Error(data.error?.message || `Ошибка HTTP ${response.status}`);
        error.code = data.error?.code;
        throw error;
    }
    return data;
}

const showError = (error) => { feedback.textContent = error.message; };
const currentProject = () => projects.find((project) => project.id === activeProjectId);
const draftKey = (id) => draftPrefix + id;

function renderTaskAssignee(task) {
    const employee = employees.find((item) => item.id === task.assigneeId);
    const row = element("div", "task-assignee");
    const name = employee?.name || (task.assigneeId ? "Исполнитель не найден" : "Не назначен");
    const initials = employee?.name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toLocaleUpperCase("ru-RU") || "—";
    const avatarUrl = employee?.avatar_url;
    const safeAvatarUrl = typeof avatarUrl === "string" && (/^https:\/\//i.test(avatarUrl) || (avatarUrl.startsWith("/") && !avatarUrl.startsWith("//") && !avatarUrl.includes("\\"))) ? avatarUrl : "";
    if (safeAvatarUrl) {
        const avatar = element("img", "task-assignee-avatar");
        avatar.src = safeAvatarUrl;
        avatar.alt = "";
        avatar.loading = "lazy";
        avatar.referrerPolicy = "no-referrer";
        avatar.addEventListener("error", () => avatar.replaceWith(element("span", "task-assignee-initials", initials)), { once: true });
        row.appendChild(avatar);
    } else {
        row.appendChild(element("span", "task-assignee-initials", initials));
    }
    row.appendChild(element("span", "task-assignee-name", name));
    return row;
}

function getDraft(id) {
    try {
        const value = JSON.parse(localStorage.getItem(draftKey(id)));
        return value && typeof value.requestId === "string" && typeof value.title === "string" && value.projectId === id ? value : null;
    } catch { return null; }
}
function clearDraft(id) { try { localStorage.removeItem(draftKey(id)); } catch { /* Повтор с тем же ID безопасен. */ } }

function setTaskComposerOpen(open) {
    taskComposer.hidden = !open;
    toggleTaskComposer.setAttribute("aria-expanded", String(open));
}

function updateControls() {
    const project = currentProject();
    const writable = Boolean(configured && project && !project.archived);
    taskInput.disabled = busy || !writable;
    addTaskButton.disabled = busy || !writable;
    if (byId("assigneeSelect")) byId("assigneeSelect").disabled = busy || !writable;
    byId("taskTypeSelect").disabled = busy || !writable;
    byId("skipAi").disabled = busy || !writable;
    byId("openDecomposition").disabled = busy || !project || project.archived;
    byId("openSprints").disabled = !project || project.archived;
    byId("openTaskArchive").disabled = busy || !activeProjectId;
    toggleTaskComposer.disabled = !project || project.archived;
    addTaskButton.textContent = busy ? "Подготавливаем карточку…" : "Подготовить карточку";
    byId("projectInfo").textContent = activeProjectId === "legacy" ? "Архив прежних задач без подтверждённой привязки. Внешние операции отключены." : project ? `${project.fullName}${project.archived ? " · проект отключён" : ""}` : "Выберите проект на странице «Проекты», чтобы начать работу.";
    renderBoard();
}

async function selectProject(id) {
    const changed = activeProjectId !== id;
    if (changed) {
        byId("taskDialog").close();
        if (archiveDialog.open) archiveDialog.close();
        if (byId("decompositionDialog").open) byId("decompositionDialog").close();
        if (byId("sprintDialog").open) byId("sprintDialog").close();
    }
    activeProjectId = id;
    try { sessionStorage.setItem("task-manager.active-project.v1", id); } catch { /* Выбор сохранён только до закрытия вкладки. */ }
    boardTasks = [];
    const pending = getDraft(id);
    if (changed || pending) {
        taskInput.value = pending?.title || "";
        byId("taskTypeSelect").value = pending?.type || "feature";
        byId("skipAi").checked = pending?.useAi === false;
    }
    const project = currentProject();
    if (changed || pending || !project || project.archived) {
        setTaskComposerOpen(Boolean(pending && project && !project.archived));
    }
    updateControls();
    await refreshBoard();
}

async function refreshBoard({ background = false } = {}) {
    const version = ++boardVersion;
    const projectId = activeProjectId;
    if (!projectId) { boardTasks = []; renderBoard(); return; }
    const { tasks } = await api(`/api/tasks?projectId=${encodeURIComponent(projectId)}`);
    if (version !== boardVersion || projectId !== activeProjectId || (background && (busy || document.hidden || byId("taskDialog").open))) return;
    if (background && JSON.stringify(boardTasks) === JSON.stringify(tasks)) return;
    boardTasks = tasks;
    const draft = getDraft(projectId);
    if (draft && tasks.some((task) => task.requestId === draft.requestId)) {
        clearDraft(projectId);
        if (taskInput.value.trim() === draft.title) taskInput.value = "";
    }
    updateControls();
}

async function refreshProjects(preferredId) {
    const [status, data] = await Promise.all([api("/api/status"), api("/api/projects")]);
    configured = status.configured;
    projects = data.projects;
    connectionStatus.textContent = configured ? "" : "Создание задач недоступно. Проверьте подключение на странице «Проекты».";
    let saved = "";
    try { saved = sessionStorage.getItem("task-manager.active-project.v1") || ""; } catch { /* Необязательная настройка. */ }
    const requested = preferredId || activeProjectId || new URLSearchParams(location.search).get("projectId") || saved;
    const id = projects.some((project) => project.id === requested) || (requested === "legacy" && status.hasLegacyTasks) ? requested : projects.find((project) => !project.archived)?.id || "";
    await selectProject(id);
}

async function addTask() {
    const project = currentProject();
    if (busy || !configured || !project || project.archived) return;
    const title = taskInput.value.trim();
    if (!title) { feedback.textContent = "Введите название задачи."; taskInput.focus(); return; }
    let draft = getDraft(project.id);
    if (draft && (draft.title !== title || (draft.type || "feature") !== byId("taskTypeSelect").value || (draft.useAi ?? true) !== !byId("skipAi").checked)) {
        feedback.textContent = "Обновите доску или повторите незавершённый запрос с прежним названием.";
        taskInput.value = draft.title;
        byId("taskTypeSelect").value = draft.type || "feature";
        byId("skipAi").checked = draft.useAi === false;
        return;
    }
    draft = draft || { projectId: project.id, requestId: crypto.randomUUID(), title, type: byId("taskTypeSelect").value, grilling: true, readableBranch: true, useAi: !byId("skipAi").checked, assigneeId: byId("assigneeSelect")?.value || null };
    try { localStorage.setItem(draftKey(project.id), JSON.stringify(draft)); } catch {
        feedback.textContent = "Разрешите локальное хранилище браузера для сохранения requestId.";
        return;
    }
    busy = true;
    boardVersion++;
    feedback.textContent = `Подготавливаем черновик для ${project.fullName}. Ветка появится после подтверждения.`;
    updateControls();
    try {
        const { task } = await api("/api/tasks", { method: "POST", body: JSON.stringify(draft) });
        clearDraft(project.id);
        if (activeProjectId === project.id) {
            taskInput.value = "";
            if (document.activeElement && taskComposer.contains(document.activeElement)) toggleTaskComposer.focus();
            setTaskComposerOpen(false);
            if (!task.archivedAt) boardTasks = [...boardTasks.filter((item) => item.id !== task.id), task];
            if (!task.archivedAt && !task.branch) {
                openTaskId = task.id;
                renderTaskDetails();
                if (!byId("taskDialog").open) byId("taskDialog").showModal();
            }
        }
        feedback.textContent = `${project.fullName}: ${task.archivedAt ? "карточка уже в архиве" : task.state === "branch_created" ? "задача и ветка созданы" : "черновик сохранён — откройте карточку для проверки"}.`;
    } catch (error) { showError(error); }
    finally { busy = false; updateControls(); }
}

function renderTaskArchive(view) {
    const list = byId("taskArchiveList");
    const status = byId("taskArchiveStatus");
    list.replaceChildren();
    status.textContent = view.message || (view.tasks.length ? "" : "В архиве пока нет карточек.");
    for (const task of view.tasks) {
        const row = element("li", "archive-task");
        const details = element("div");
        details.appendChild(element("strong", "", task.title));
        details.appendChild(element("p", "archive-task-column", columnNames[task.column] || columnNames.todo));
        row.appendChild(details);
        const restore = element("button", "btn light", "Вернуть на доску");
        restore.type = "button";
        restore.disabled = busy;
        restore.setAttribute("aria-label", `Вернуть на доску: ${task.title}`);
        restore.addEventListener("click", () => changeTaskArchive(task, false));
        row.appendChild(restore);
        list.appendChild(row);
    }
}

async function loadTaskArchive(view, message = "") {
    try {
        const { tasks } = await api(`/api/tasks?projectId=${encodeURIComponent(view.projectId)}&archived=true`);
        if (archiveView !== view || !archiveDialog.open) return;
        view.tasks = tasks.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
        view.message = message;
    } catch (error) {
        view.message = error.message;
    }
    if (archiveView === view && archiveDialog.open) renderTaskArchive(view);
}

async function changeTaskArchive(task, archived) {
    const projectId = task.projectId || "legacy";
    if (busy || activeProjectId !== projectId) return;
    const view = archiveView;
    busy = true;
    boardVersion++;
    updateControls();
    if (!archived) renderTaskArchive(view);
    let restored = false;
    try {
        const { task: result } = await api(`/api/tasks/${task.id}/archive`, {
            method: "POST", body: JSON.stringify({ projectId, archived, expectedRevision: task.editRevision || 0 })
        });
        if (activeProjectId !== projectId) return;
        taskActionErrors.delete(task.id);
        boardTasks = boardTasks.filter((item) => item.id !== task.id);
        if (archived) {
            byId("taskDialog").close();
            feedback.textContent = "Карточка перемещена в архив.";
        } else {
            boardTasks.push(result);
            view.tasks = view.tasks.filter((item) => item.id !== task.id);
            view.message = "Карточка возвращена на доску.";
            feedback.textContent = view.message;
            restored = true;
        }
    } catch (error) {
        if (activeProjectId !== projectId) return;
        if (archived) {
            taskActionErrors.set(task.id, error.message);
            if (error.code === "task_changed") await refreshBoard().catch(showError);
        } else {
            view.message = error.message;
            if (error.code === "task_changed") await loadTaskArchive(view, error.message);
        }
    } finally {
        busy = false;
        updateControls();
        if (view && archiveView === view && archiveDialog.open) {
            renderTaskArchive(view);
            if (restored) byId("closeTaskArchive").focus();
        }
    }
}

async function updateTask(task, action, body = {}) {
    if (busy) return;
    busy = true;
    boardVersion++;
    if (action === "confirm") feedback.textContent = "Создаём ветку в GitHub…";
    else if (action === "column" && body.column === "review") feedback.textContent = "Перемещаем карточку и создаём Pull Request…";
    else if (action === "pull-request/retry") feedback.textContent = "Проверяем GitHub и повторяем создание Pull Request…";
    else if (action === "review/retry") feedback.textContent = "Повторно проверяем текущие изменения PR…";
    updateControls();
    try {
        const { task: result } = await api(`/api/tasks/${task.id}/${action}`, { method: "POST", body: JSON.stringify(body) });
        taskActionErrors.delete(task.id);
        if (action === "branch/retry" && !result.branch) editorDrafts.delete(task.id);
        if (activeProjectId === task.projectId) boardTasks = boardTasks.map((item) => item.id === task.id ? result : item);
        feedback.textContent = result.error?.message || `${task.repository}: задача обновлена.`;
    } catch (error) { taskActionErrors.set(task.id, error.message); showError(error); }
    finally { busy = false; updateControls(); }
}

async function saveConfirmedTask(task, body) {
    if (busy) return;
    busy = true;
    boardVersion++;
    updateControls();
    try {
        const { task: result, assignmentWarnings = [] } = await api(`/api/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify(body) });
        taskActionErrors.delete(task.id);
        confirmedEditorDrafts.delete(task.id);
        if (activeProjectId === task.projectId) boardTasks = boardTasks.map((item) => item.id === task.id ? result : item);
        feedback.textContent = `${task.repository}: изменения сохранены.${assignmentWarnings.length ? ` Внимание: ${assignmentWarnings.join(" ")}` : ""}`;
    } catch (error) {
        if (error.code === "task_changed" && confirmedEditorDrafts.has(task.id)) confirmedEditorDrafts.get(task.id).conflict = true;
        taskActionErrors.set(task.id, error.message);
        showError(error);
    }
    finally { busy = false; updateControls(); }
}

function appendWorkStatus(container, task) {
    const status = task.workStatus;
    if (status === "none" || !Object.hasOwn(TaskWorkStatuses, status)) return;
    const label = TaskWorkStatuses[status].label;
    const badge = element("span", `task-work-status task-work-status--${status}`, label);
    badge.setAttribute("aria-label", `Отметка исполнителя: ${label}`);
    container.appendChild(badge);
}

const reviewStateLabels = {
    running: "ИИ проверяет PR",
    completed: "ИИ проверил PR",
    limited: "Проверка PR частичная",
    skipped: "Проверка PR пропущена",
    stale: "Нужна проверка новой версии",
    error: "Ошибка проверки PR"
};

function appendReviewBadge(container, task) {
    const state = task.review?.state;
    if (!Object.hasOwn(reviewStateLabels, state)) return;
    const badge = element("span", `task-review-status task-review-status--${state}`, reviewStateLabels[state]);
    badge.setAttribute("aria-label", task.review.summary || reviewStateLabels[state]);
    container.appendChild(badge);
}

function appendOriginalRequest(container, source, ...visibleTexts) {
    const normalize = (value) => (value || "").trim().replace(/\s+/g, " ").toLocaleLowerCase("ru-RU");
    const original = normalize(source);
    if (!original || visibleTexts.some((text) => normalize(text) === original)) return;
    const details = element("details", "task-original-request");
    details.appendChild(element("summary", "", "Исходный запрос"));
    details.appendChild(element("p", "task-source", source));
    container.appendChild(details);
}

function renderBoard() {
    for (const column of columns) byId(column).replaceChildren();
    const query = byId("taskSearch").value.trim().toLocaleLowerCase("ru-RU");
    for (const task of boardTasks.filter((item) => [item.title, item.input, item.description, ...(item.clarifications || []).map((item) => item.answer), item.branch, ...(item.acceptanceCriteria || []), ...(item.steps || [])].join(" ").toLocaleLowerCase("ru-RU").includes(query))) {
        const card = element("div", "task");
        card.dataset.taskId = task.id;
        card.draggable = !busy;
        card.addEventListener("dragstart", (event) => event.dataTransfer.setData("text/plain", task.id));
        const openButton = element("button", "task-title task-open", task.title);
        openButton.type = "button";
        openButton.setAttribute("aria-label", `Открыть задачу: ${task.title}`);
        openButton.addEventListener("click", () => {
            openTaskId = task.id;
            renderTaskDetails();
            byId("taskDialog").showModal();
        });
        card.appendChild(openButton);
        card.appendChild(renderTaskAssignee(task));
        if (task.pullRequest?.status === "created" && typeof task.pullRequest.number === "number") {
            try {
                const prUrl = new URL(task.pullRequest.url);
                if (prUrl.protocol === "https:" && prUrl.hostname === "github.com") {
                    const prLink = element("a", "task-pr-link", `PR #${task.pullRequest.number}`);
                    prLink.href = prUrl.href;
                    prLink.target = "_blank";
                    prLink.rel = "noopener noreferrer";
                    prLink.setAttribute("aria-label", `Открыть Pull Request #${task.pullRequest.number}`);
                    card.appendChild(prLink);
                }
            } catch { /* Скрываем ссылку, если в сохранённых данных некорректный адрес. */ }
        }
        appendWorkStatus(card, task);
        appendReviewBadge(card, task);
        const taskColumn = columns.includes(task.column) ? task.column : "todo";
        byId(taskColumn).appendChild(card);
    }
    for (const column of columns) byId(`${column}Count`).textContent = String(byId(column).children.length);
    if (byId("taskDialog").open) renderTaskDetails();
}

function renderTaskDetails() {
    const task = boardTasks.find((item) => item.id === openTaskId);
    if (!task) { byId("taskDialog").close(); return; }
    const editingConfirmed = confirmedEditorDrafts.has(task.id);
    byId("archiveTask").disabled = busy || editingConfirmed;
    byId("taskDialogTitle").textContent = task.title;
    const content = byId("taskDialogContent");
    content.replaceChildren();
    const interviewing = Boolean(task.grillingVersion && !task.branch);
    byId("taskDialog").className = interviewing ? "interview-dialog" : "";
    appendWorkStatus(content, task);
    if (!editingConfirmed && TaskWorkStatuses[task.workStatus]?.comment && task.workStatusComment) {
        const comment = element("section", "task-work-comment");
        comment.appendChild(element("strong", "", "Комментарий к отметке"));
        comment.appendChild(element("p", "", task.workStatusComment));
        content.appendChild(comment);
    }
    if (interviewing) {
        renderInterview(task, content);
        return;
    }
    content.appendChild(element("div", "task-status", task.repository));
    content.appendChild(element("p", "", `Тип задачи: ${Object.hasOwn(taskTypeLabels, task.type) ? taskTypeLabels[task.type] : "Не указан"}`));
    if (!editingConfirmed && (task.branch || task.confirmedAt)) {
        content.appendChild(element("p", "", `Плановая оценка: ${task.estimatedHours == null ? "не указана" : `${task.estimatedHours} ч.`}`));
        const groupNames = (task.requiredGroups || []).map((id) => EmployeeOptions.groups.find((group) => group.id === id)?.name || id);
        content.appendChild(element("p", "", `Компетенции: ${groupNames.join(", ") || "не указаны"}`));
        if (task.requiredTechnologies?.length) content.appendChild(element("p", "", `Технологии: ${task.requiredTechnologies.join(", ")}`));
    }
    if (!editingConfirmed) content.appendChild(element("p", "", `Исполнитель: ${task.assigneeId ? employees.find((employee) => employee.id === task.assigneeId)?.name || task.assigneeId : "Не назначен"}`));
    const branch = element("div", "task-branch");
    if (task.state === "branch_created" && task.branchUrl?.startsWith("https://github.com/")) {
        const link = element("a", "", task.branch);
        link.href = task.branchUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        branch.appendChild(link);
    } else if (task.branch) branch.textContent = `Ветка: ${task.branch}`;
    else branch.textContent = task.confirmedAt ? "Ветка ещё не создана" : "Ветка будет создана после подтверждения карточки";
    content.appendChild(branch);
    content.appendChild(element("div", "task-status", task.legacyUnlinked ? "Нужна подтверждённая привязка к проекту" : stateLabels[task.state] || task.state));
    if (task.error) content.appendChild(element("div", "task-error", task.error.message));
    if (taskActionErrors.has(task.id)) content.appendChild(element("p", "task-error", taskActionErrors.get(task.id)));
    if (task.pullRequest?.status === "created" && /^https:\/\/github\.com\//.test(task.pullRequest.url || "")) {
        const pr = element("section", "task-pull-request");
        const link = element("a", "", `Pull Request #${task.pullRequest.number}`);
        link.href = task.pullRequest.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        pr.appendChild(link);
        content.appendChild(pr);
    } else if (task.pullRequest?.status === "error") {
        const prError = task.pullRequest.error?.message || "Не удалось создать Pull Request.";
        content.appendChild(element("p", "task-error", prError));
        if (task.column === "review") {
            const retryPr = element("button", "", "Повторить создание PR");
            retryPr.type = "button";
            retryPr.disabled = busy || currentProject()?.archived === true;
            retryPr.addEventListener("click", () => updateTask(task, "pull-request/retry"));
            content.appendChild(retryPr);
        }
    }
    if (task.review && Object.hasOwn(reviewStateLabels, task.review.state)) {
        const review = element("section", "task-review-result");
        review.appendChild(element("strong", "", reviewStateLabels[task.review.state]));
        if (task.review.summary) review.appendChild(element("p", "", task.review.summary));
        if (typeof task.review.headSha === "string" && /^[a-f\d]{40}$/i.test(task.review.headSha)) {
            review.appendChild(element("p", "", `Проверенный коммит: ${task.review.headSha.slice(0, 8)}`));
        }
        try {
            const resultUrl = new URL(task.review.reviewUrl);
            if (resultUrl.protocol === "https:" && resultUrl.hostname === "github.com") {
                const resultLink = element("a", "", "Открыть результат в GitHub");
                resultLink.href = resultUrl.href;
                resultLink.target = "_blank";
                resultLink.rel = "noopener noreferrer";
                review.appendChild(resultLink);
            }
        } catch { /* URL результата может отсутствовать, например при ошибке. */ }
        if (["error", "stale", "limited", "skipped"].includes(task.review.state) && task.pullRequest?.status === "created") {
            const retryReview = element("button", "", "Повторить проверку PR");
            retryReview.type = "button";
            retryReview.disabled = busy || currentProject()?.archived === true;
            retryReview.addEventListener("click", () => updateTask(task, "review/retry"));
            review.appendChild(retryReview);
        }
        content.appendChild(review);
    }
    const details = element("div", "task-details");
    appendOriginalRequest(details, task.input, task.title, task.description);
    if (task.projectId && !task.branch && !task.confirmedAt) {
        renderDraftEditor(task, details);
    } else if (editingConfirmed) {
        renderConfirmedEditor(task, details);
        for (const item of task.clarifications || []) {
            details.appendChild(element("strong", "", item.question));
            details.appendChild(element("p", "task-source", item.answer));
        }
    } else if (task.description) {
        details.appendChild(element("strong", "", "Описание:"));
        details.appendChild(element("p", "task-source", task.description));
        for (const item of task.clarifications || []) {
            details.appendChild(element("strong", "", item.question));
            details.appendChild(element("p", "task-source", item.answer));
        }
    }
    for (const [label, tag, items] of [["Критерии приёмки:", "ul", task.acceptanceCriteria], ["Шаги реализации:", "ol", task.steps]]) {
        if (!items?.length) continue;
        details.appendChild(element("strong", "", label));
        const list = element(tag);
        for (const item of items) list.appendChild(element("li", "", item));
        details.appendChild(list);
    }
    content.appendChild(details);
    if (task.projectId && task.branch && task.state === "branch_created" && !editingConfirmed) {
        const tests = element("button", "", "Проверка функции");
        tests.type = "button";
        tests.disabled = busy || currentProject()?.archived === true;
        tests.addEventListener("click", () => openTestAssistant(task));
        content.appendChild(tests);
    }
    if ((task.branch || task.confirmedAt) && !task.legacyUnlinked && !editingConfirmed) {
        const edit = element("button", "", "Редактировать карточку");
        edit.disabled = busy || currentProject()?.archived === true;
        edit.addEventListener("click", () => {
            confirmedEditorDrafts.set(task.id, { title: task.title, description: task.description || "", assigneeId: task.assigneeId || "", workStatus: task.workStatus || "none", workStatusComment: task.workStatusComment || "", estimatedHours: task.estimatedHours ?? null, requiredGroups: task.requiredGroups || [], requiredTechnologies: task.requiredTechnologies || [], expectedRevision: task.editRevision || 0 });
            taskActionErrors.delete(task.id);
            renderTaskDetails();
        });
        content.appendChild(edit);
    }
    if (task.confirmedAt && !task.branch) {
        const create = element("button", "", "Создать ветку в GitHub");
        create.type = "button";
        create.disabled = busy || currentProject()?.archived;
        create.addEventListener("click", () => updateTask(task, "confirm"));
        content.appendChild(create);
    } else if (task.state !== "branch_created" && !task.legacyUnlinked) {
        const retry = element("button", "", task.branch ? "Повторить создание ветки" : "Повторить подготовку с ИИ");
        retry.disabled = busy || currentProject()?.archived;
        retry.addEventListener("click", () => updateTask(task, "branch/retry"));
        content.appendChild(retry);
    }
}

function interviewDraft(task) {
    let saved = editorDrafts.get(task.id);
    const key = `task-manager.interview.v1:${task.id}`;
    if (!saved || saved.draftRevision !== task.draftRevision) {
        try { saved = JSON.parse(localStorage.getItem(key)); } catch { saved = null; }
        if (!saved || saved.draftRevision !== task.draftRevision || !Array.isArray(saved.answers) || saved.answers.length !== task.questions.length || !saved.answers.every((answer) => typeof answer === "string" && answer.length <= 1000)) {
            saved = { draftRevision: task.draftRevision, title: task.title, description: task.description, answers: task.questions.map(() => "") };
        }
        editorDrafts.set(task.id, saved);
    }
    return { saved, persist() { try { localStorage.setItem(key, JSON.stringify(saved)); } catch { /* In-memory draft remains available. */ } } };
}

function renderInterview(task, container) {
    const current = task.grillingRounds || 0;
    const previousPage = interviewPages.get(task.id);
    const page = previousPage?.revision === task.draftRevision ? Math.min(previousPage.page, current) : current;
    interviewPages.set(task.id, { revision: task.draftRevision, page });
    const history = page < current;
    const asking = !history && task.state === "clarification_required";
    const final = !history && task.grillingReady && task.state === "draft_ready";
    const { saved, persist } = interviewDraft(task);
    byId("taskDialogTitle").textContent = final ? "Проверьте информацию о задаче" : `Уточнение задачи · Раунд ${page + 1}`;
    const intro = element("div", "interview-intro");
    if (history || asking) intro.appendChild(element("p", "interview-task", task.title));
    appendOriginalRequest(intro, task.input, ...(history || asking ? [task.title] : [saved.title, saved.description]));
    intro.appendChild(element("p", "interview-hint", history ? "Отправленный раунд · ответы доступны только для просмотра" : final ? "Проверьте название и описание перед созданием ветки." : "Зададим только необходимые уточнения — до 30 вопросов. Если задача ясна, перейдём к проверке карточки."));
    if (!history && current === 0 && !final) intro.appendChild(element("p", "interview-notice", "Проверьте ответы перед отправкой. После отправки раунда изменить их будет нельзя."));
    container.appendChild(intro);
    const body = element("div", "interview-body");
    container.appendChild(body);
    const error = element("p", "task-error interview-error", taskActionErrors.get(task.id) || task.error?.message || "");
    error.setAttribute("role", "alert");
    const inputs = [];
    let editorAction;
    if (history || asking) {
        const questions = history ? (task.clarifications || []).filter((item) => item.round === page + 1) : task.questions.map((question, index) => ({ question, answer: saved.answers[index] || "" }));
        const grid = element("div", "interview-questions");
        questions.forEach((item, index) => {
            const label = element("label", "interview-question");
            label.appendChild(element("span", "question-number", String(index + 1).padStart(2, "0")));
            label.appendChild(element("span", "question-title", item.question));
            const input = element("textarea");
            input.rows = 2;
            input.maxLength = 1000;
            input.placeholder = "Ваш ответ…";
            input.value = item.answer;
            input.readOnly = history;
            input.disabled = busy;
            input.dataset.editor = "answers";
            if (!history) input.addEventListener("input", () => { saved.answers[index] = input.value; input.setAttribute("aria-invalid", "false"); persist(); });
            label.appendChild(input);
            grid.appendChild(label);
            inputs.push(input);
        });
        body.appendChild(grid);
    } else {
        editorAction = renderDraftEditor(task, body, false);
    }
    body.appendChild(error);
    const footer = element("div", "interview-footer");
    const previous = element("button", "interview-back", "← Предыдущий раунд");
    previous.disabled = busy || page === 0;
    previous.addEventListener("click", () => { interviewPages.set(task.id, { revision: task.draftRevision, page: page - 1 }); renderTaskDetails(); });
    footer.appendChild(previous);
    if (asking || history) {
        const next = element("button", "confirm-task", history ? "Далее →" : busy ? "Анализируем ответы…" : "Далее →");
        next.disabled = busy || currentProject()?.archived;
        next.addEventListener("click", () => {
            if (history) { interviewPages.set(task.id, { revision: task.draftRevision, page: page + 1 }); renderTaskDetails(); return; }
            const empty = inputs.filter((input) => !input.value.trim());
            if (empty.length) {
                empty.forEach((input) => input.setAttribute("aria-invalid", "true"));
                error.textContent = "Ответьте на выделенные вопросы перед отправкой.";
                empty[0].focus();
                return;
            }
            return updateTask(task, "clarify", { title: saved.title, description: saved.description, answers: inputs.map((input) => input.value), draftRevision: task.draftRevision });
        });
        footer.appendChild(next);
    }
    if (!asking && !history) {
        if (task.state === "generation_error") {
            const retry = element("button", "interview-retry", "Повторить с ИИ");
            retry.disabled = busy || currentProject()?.archived;
            retry.addEventListener("click", () => updateTask(task, "branch/retry"));
            footer.appendChild(retry);
        }
        if (editorAction) footer.appendChild(editorAction);
    }
    container.appendChild(footer);
}

function renderDraftEditor(task, container, appendAction = true) {
    const previous = editorDrafts.get(task.id);
    const saved = previous && previous.draftRevision === task.draftRevision ? previous : { draftRevision: task.draftRevision, title: task.title, description: task.description || task.input, answers: (task.questions || []).map(() => "") };
    editorDrafts.set(task.id, saved);
    const fields = [];
    function field(labelText, value, max, key, index) {
        const label = element("label", "draft-field", labelText);
        const input = element((key === "title" || key === "branchSlug") ? "input" : "textarea");
        input.value = value;
        input.maxLength = max;
        input.disabled = busy;
        input.dataset.editor = key;
        input.addEventListener("input", () => {
            if (key === "answers") saved.answers[index] = input.value;
            else saved[key] = input.value;
        });
        label.appendChild(input);
        container.appendChild(label);
        fields.push(input);
        return input;
    }
    const titleField = field("Название", saved.title, 300, "title");
    const descriptionField = field("Описание — проверьте и при необходимости измените", saved.description, 1500, "description");
    let branchField;
    if (task.branchNamingVersion && (!task.grillingVersion || task.state !== "clarification_required")) {
        branchField = field("Название ветки — смысловая часть на английском", saved.branchSlug ?? task.branchSlug ?? "", 60, "branchSlug");
        branchField.placeholder = "habit-categories";
        const preview = element("p", "interview-hint");
        const updatePreview = () => { preview.textContent = `${branchPrefixes[task.type] || "feat"}/${branchField.value || "название"}-${task.id.replace(/-/g, "").slice(0, 8)}`; };
        branchField.addEventListener("input", () => { saved.branchSlug = branchField.value; error.textContent = ""; updatePreview(); });
        updatePreview();
        container.appendChild(preview);
        if (task.branchSuggestionError) container.appendChild(element("p", "interview-hint", task.branchSuggestionError));
    }
    if (task.questions?.length) container.appendChild(element("p", "", "Если вопрос не относится к задаче, укажите это в ответе."));
    const answers = (task.questions || []).map((question, index) => field(question, saved.answers[index] || "", 1000, "answers", index));
    const error = element("p", "task-error");
    error.setAttribute("role", "alert");
    container.appendChild(error);
    const manualFallback = task.grillingVersion && task.state === "generation_error";
    const clarifying = task.grillingVersion && task.state === "clarification_required";
    const confirm = element("button", "confirm-task", clarifying ? "Отправить ответы и продолжить уточнение" : manualFallback ? "Подтвердить вручную без завершения ИИ и создать ветку" : "Подтвердить карточку и создать ветку");
    confirm.disabled = busy || currentProject()?.archived || Boolean(task.grillingVersion && !clarifying && !manualFallback && !task.grillingReady);
    confirm.addEventListener("click", () => {
        if (branchField && (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(branchField.value) || branchField.value.length < 3 || branchField.value.length > 60)) {
            error.textContent = "Введите название ветки на английском: строчные буквы, цифры и одиночные дефисы. Без префикса и ID.";
            branchField.focus();
            return;
        }
        if (fields.some((input) => !input.value.trim())) {
            error.textContent = "Заполните название, описание и ответы на все вопросы.";
            return;
        }
        return updateTask(task, clarifying ? "clarify" : "confirm", { ...(manualFallback ? { manual: true } : {}), ...(branchField ? { branchSlug: branchField.value } : {}), title: titleField.value, description: descriptionField.value, answers: answers.map((input) => input.value), draftRevision: task.draftRevision });
    });
    if (appendAction) container.appendChild(confirm);
    return confirm;
}

function renderConfirmedEditor(task, container) {
    const saved = confirmedEditorDrafts.get(task.id);
    const title = element("input");
    title.value = saved.title;
    title.maxLength = 300;
    title.disabled = busy;
    title.addEventListener("input", () => { saved.title = title.value; });
    const titleLabel = element("label", "draft-field", "Название");
    titleLabel.appendChild(title);
    container.appendChild(titleLabel);

    const description = element("textarea");
    description.value = saved.description;
    description.maxLength = 1500;
    description.disabled = busy;
    description.addEventListener("input", () => { saved.description = description.value; });
    const descriptionLabel = element("label", "draft-field", "Описание");
    descriptionLabel.appendChild(description);
    container.appendChild(descriptionLabel);

    const assignee = element("select");
    const unassigned = element("option", "", "Не назначен");
    unassigned.value = "";
    assignee.appendChild(unassigned);
    if (saved.assigneeId && !employees.some((employee) => employee.id === saved.assigneeId)) {
        const unknown = element("option", "", `Неизвестный исполнитель (${saved.assigneeId})`);
        unknown.value = saved.assigneeId;
        assignee.appendChild(unknown);
    }
    for (const employee of employees) {
        const option = element("option", "", `${employee.name} — ${employee.role}`);
        option.value = employee.id;
        assignee.appendChild(option);
    }
    assignee.value = saved.assigneeId;
    assignee.disabled = busy;
    assignee.addEventListener("change", () => { saved.assigneeId = assignee.value; saved.assignmentMode = undefined; });
    const assigneeLabel = element("label", "draft-field", "Исполнитель");
    assigneeLabel.appendChild(assignee);
    container.appendChild(assigneeLabel);

    const workStatus = element("select");
    for (const [value, info] of Object.entries(TaskWorkStatuses)) {
        const option = element("option", "", info.label);
        option.value = value;
        workStatus.appendChild(option);
    }
    workStatus.value = saved.workStatus;
    workStatus.disabled = busy;
    const statusLabel = element("label", "draft-field", "Отметка исполнителя");
    statusLabel.appendChild(workStatus);
    container.appendChild(statusLabel);
    const statusComment = element("textarea");
    statusComment.value = saved.workStatusComment;
    statusComment.maxLength = 1000;
    statusComment.rows = 3;
    const commentLabel = element("label", "draft-field task-work-comment-editor", "Комментарий к отметке *");
    commentLabel.appendChild(statusComment);
    container.appendChild(commentLabel);
    function updateCommentField() {
        const required = TaskWorkStatuses[saved.workStatus]?.comment === true;
        commentLabel.hidden = !required;
        statusComment.required = required;
        statusComment.disabled = busy || !required;
    }
    workStatus.addEventListener("change", () => {
        if (saved.workStatus !== workStatus.value) { saved.workStatusComment = ""; statusComment.value = ""; }
        saved.workStatus = workStatus.value;
        updateCommentField();
    });
    statusComment.addEventListener("input", () => { saved.workStatusComment = statusComment.value; });
    updateCommentField();

    const hours = element("input");
    hours.type = "number";
    hours.min = "0.5";
    hours.max = "10000";
    hours.step = "0.5";
    hours.value = saved.estimatedHours ?? "";
    hours.disabled = busy;
    const hoursLabel = element("label", "draft-field", "Плановая оценка, ч.");
    hoursLabel.appendChild(hours);
    container.appendChild(hoursLabel);
    const planningBox = element("section", "task-planning");
    function planningChoices(title, entries, field) {
        const fieldset = element("fieldset", "planning-choices");
        fieldset.appendChild(element("legend", "", title));
        const choices = [];
        for (const item of entries) {
            const label = element("label", "planning-choice");
            const input = element("input");
            input.type = "checkbox";
            input.value = item.value;
            input.checked = saved[field].includes(item.value);
            input.disabled = busy;
            choices.push(input);
            input.addEventListener("change", () => {
                saved[field] = choices.filter((choice) => choice.checked).map((choice) => choice.value);
                invalidateRecommendation();
            });
            label.appendChild(input);
            label.appendChild(element("span", "", item.label));
            fieldset.appendChild(label);
        }
        planningBox.appendChild(fieldset);
    }
    planningChoices("Требуемые компетенции", EmployeeOptions.groups.map((group) => ({ value: group.id, label: group.name })), "requiredGroups");
    planningChoices("Желательные технологии", EmployeeOptions.technologies.flatMap(([, entries]) => entries.map((name) => ({ value: name, label: name }))), "requiredTechnologies");
    container.appendChild(planningBox);
    const candidates = element("div", "assignment-candidates");
    const recommend = element("button", "", "Подобрать исполнителя");
    recommend.type = "button";
    recommend.disabled = busy || saved.conflict || currentProject()?.archived === true;
    const planningStatus = element("p", "");
    planningStatus.setAttribute("role", "status");
    let previewSequence = 0;
    function invalidateRecommendation() {
        previewSequence++;
        candidates.replaceChildren();
        planningStatus.textContent = saved.assignmentMode === "recommended" ? "Требования изменены. Выбранный исполнитель будет проверен повторно при сохранении." : "";
    }
    hours.addEventListener("input", () => { saved.estimatedHours = hours.value === "" ? null : Number(hours.value); invalidateRecommendation(); });
    recommend.addEventListener("click", async () => {
        const sequence = ++previewSequence;
        recommend.disabled = true;
        candidates.replaceChildren();
        planningStatus.textContent = "Подбираем исполнителей…";
        try {
            const preview = await api(`/api/tasks/${encodeURIComponent(task.id)}/assignment-preview`, { method: "POST", body: JSON.stringify({ projectId: task.projectId, expectedRevision: saved.expectedRevision, estimatedHours: saved.estimatedHours, requiredGroups: saved.requiredGroups, requiredTechnologies: saved.requiredTechnologies }) });
            if (sequence !== previewSequence || confirmedEditorDrafts.get(task.id) !== saved) return;
            planningStatus.textContent = preview.recommendedId ? "Выберите исполнителя и сохраните карточку. Нагрузка будет проверена повторно." : "Подходящих исполнителей нет. Проверьте оценку, компетенции и доступные часы.";
            for (const candidate of preview.candidates) {
                const row = element("div", "assignment-candidate");
                row.appendChild(element("strong", "", candidate.name));
                row.appendChild(element("p", "", `Свободно: ${candidate.availableHours} ч. · после назначения: ${candidate.projectedHours} / ${candidate.capacity} ч. · совпадений технологий: ${candidate.matchingTechnologies.length}`));
                if (candidate.reasons.length) row.appendChild(element("p", "task-error", candidate.reasons.join(" ")));
                if (candidate.eligible) {
                    const choose = element("button", "", "Выбрать исполнителя");
                    choose.type = "button";
                    choose.disabled = busy;
                    choose.addEventListener("click", () => {
                        if (sequence !== previewSequence || confirmedEditorDrafts.get(task.id) !== saved) return;
                        assignee.value = candidate.employeeId;
                        saved.assigneeId = candidate.employeeId;
                        saved.assignmentMode = "recommended";
                        planningStatus.textContent = `Выбран: ${candidate.name}. Нажмите «Сохранить изменения».`;
                    });
                    row.appendChild(choose);
                }
                candidates.appendChild(row);
            }
        } catch (cause) { if (sequence === previewSequence) planningStatus.textContent = cause.message; }
        finally { recommend.disabled = busy || saved.conflict || currentProject()?.archived === true; }
    });
    container.appendChild(recommend);
    container.appendChild(planningStatus);
    container.appendChild(candidates);

    const error = element("p", "task-error");
    error.setAttribute("role", "alert");
    container.appendChild(error);
    const actions = element("div", "task-edit-actions");
    const save = element("button", "confirm-task", "Сохранить изменения");
    save.type = "button";
    save.disabled = busy || saved.conflict || currentProject()?.archived === true;
    save.addEventListener("click", () => {
        if (!title.value.trim() || !description.value.trim()) {
            error.textContent = "Заполните название и описание карточки.";
            return;
        }
        if (TaskWorkStatuses[saved.workStatus]?.comment && !saved.workStatusComment.trim()) {
            error.textContent = "Добавьте комментарий к выбранной отметке.";
            statusComment.focus();
            return;
        }
        const patch = { title: title.value, description: description.value, expectedRevision: saved.expectedRevision };
        if (saved.workStatus !== (task.workStatus || "none") || saved.workStatusComment !== (task.workStatusComment || "")) {
            patch.workStatus = saved.workStatus;
            patch.workStatusComment = saved.workStatusComment;
        }
        const assigneeId = assignee.value || null;
        if (assigneeId !== (task.assigneeId ?? null) || saved.assignmentMode === "recommended") patch.assigneeId = assigneeId;
        if (saved.assignmentMode === "recommended") patch.assignmentMode = "recommended";
        for (const [field, value, previous] of [["estimatedHours", saved.estimatedHours, task.estimatedHours ?? null], ["requiredGroups", saved.requiredGroups, task.requiredGroups || []], ["requiredTechnologies", saved.requiredTechnologies, task.requiredTechnologies || []]]) {
            if (JSON.stringify(value) !== JSON.stringify(previous)) patch[field] = value;
        }
        if (saved.estimatedHours !== null && (!Number.isFinite(saved.estimatedHours) || saved.estimatedHours < 0.5 || saved.estimatedHours > 10000 || !Number.isInteger(saved.estimatedHours * 2))) {
            error.textContent = "Укажите оценку от 0,5 до 10000 часов с шагом 0,5.";
            return;
        }
        return saveConfirmedTask(task, patch);
    });
    const cancel = element("button", "", "Отмена");
    cancel.type = "button";
    cancel.disabled = busy;
    cancel.addEventListener("click", () => {
        confirmedEditorDrafts.delete(task.id);
        taskActionErrors.delete(task.id);
        renderTaskDetails();
    });
    actions.appendChild(save);
    actions.appendChild(cancel);
    if (saved.conflict) {
        container.appendChild(element("p", "task-error", "Несохранённый текст оставлен в форме. Загрузка свежей версии сбросит эти правки."));
        const reload = element("button", "", "Загрузить свежую версию");
        reload.disabled = busy;
        reload.addEventListener("click", async () => {
            try {
                await refreshBoard();
                confirmedEditorDrafts.delete(task.id);
                taskActionErrors.delete(task.id);
                renderTaskDetails();
            } catch (error) { showError(error); }
        });
        actions.appendChild(reload);
    }
    container.appendChild(actions);
}

byId("closeTaskDialog").addEventListener("click", () => byId("taskDialog").close());
const openSprintPlan = setupSprintPlan({
    byId, api, element, currentProject,
    onSaved(projectId, count) {
        if (currentProject()?.id !== projectId) return;
        refreshBoard().then(() => {
            feedback.textContent = `Подзадачи в Backlog: ${count}.`;
        }).catch(() => {
            feedback.textContent = "Подзадачи сохранены. Обновите доску, чтобы их увидеть.";
        });
    }
});
setupTaskDecomposition({ byId, api, element, currentProject, taskInput, groups: EmployeeOptions.groups, openSprintPlan });
setupSprintEditor({ byId, api, element, currentProject, refreshBoard, openSprintPlan });
const openTestAssistant = setupTestAssistant({ byId, api });

toggleTaskComposer.addEventListener("click", () => {
    const open = taskComposer.hidden;
    setTaskComposerOpen(open);
    if (open && !taskInput.disabled) taskInput.focus();
});
addTaskButton.addEventListener("click", addTask);
taskInput.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); addTask(); } });
byId("refreshButton").addEventListener("click", () => refreshProjects().catch(showError));
byId("taskSearch").addEventListener("input", renderBoard);

byId("archiveTask").addEventListener("click", () => {
    const task = boardTasks.find((item) => item.id === openTaskId);
    if (task && !byId("archiveTask").disabled) return changeTaskArchive(task, true);
});
byId("openTaskArchive").addEventListener("click", () => {
    if (!activeProjectId || busy || archiveDialog.open) return;
    const view = { projectId: activeProjectId, tasks: [], message: "Загружаем архив…" };
    archiveView = view;
    renderTaskArchive(view);
    archiveDialog.showModal();
    return loadTaskArchive(view);
});
byId("closeTaskArchive").addEventListener("click", () => archiveDialog.close());

for (const column of columns) {
    byId(column).addEventListener("dragover", (event) => event.preventDefault());
    byId(column).addEventListener("drop", (event) => {
        event.preventDefault();
        const task = boardTasks.find((item) => item.id === event.dataTransfer.getData("text/plain"));
        if (task && task.column !== column) updateTask(task, "column", { column });
    });
}
refreshProjects().catch(showError);
loadEmployees().catch(showError);

// Общая доска получает изменения другого браузера, не трогая открытый редактор.
let backgroundRefresh = false;
async function syncBoard() {
    if (backgroundRefresh || busy || !activeProjectId || document.hidden || byId("taskDialog").open) return;
    backgroundRefresh = true;
    try {
        await refreshBoard({ background: true });
        if (feedback.textContent === "Нет связи с общей доской. Повторяем подключение…") feedback.textContent = "";
    } catch {
        if (!feedback.textContent) feedback.textContent = "Нет связи с общей доской. Повторяем подключение…";
    } finally { backgroundRefresh = false; }
}
setInterval(syncBoard, 5000);
