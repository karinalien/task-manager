function setupSprintEditor({ byId, api, element, currentProject, refreshBoard, openSprintPlan }) {
    const dialog = byId("sprintDialog");
    const content = byId("sprintContent");
    const picker = byId("sprintSelect");
    const name = byId("sprintName");
    const start = byId("sprintStart");
    const end = byId("sprintEnd");
    const cards = byId("sprintCards");
    const availability = byId("sprintAvailability");
    const workload = byId("sprintWorkload");
    const fields = byId("sprintFields");
    const status = byId("sprintStatus");
    const backlogButton = byId("sprintToBacklog");
    const assignment = byId("sprintAssignment");
    const assignmentTask = byId("sprintAssignmentTask");
    const assignmentEmployee = byId("sprintAssignmentEmployee");
    const assignmentStatus = byId("sprintAssignmentStatus");
    const assignmentResult = byId("sprintAssignmentResult");
    const previewButton = byId("previewSprintAssignment");
    const batchButton = byId("planSprintCards");
    const applyButton = byId("applySprintAssignment");
    const hoursText = (hours) => `${hours.toLocaleString("ru-RU")} ч`;
    let view;

    const isCurrent = (candidate) => candidate && view === candidate && dialog.open && currentProject()?.id === candidate.projectId;

    function renderPicker(state, selectedId) {
        const newOption = element("option", "", "Новый спринт");
        newOption.value = "";
        const sprints = state.sprints.map((sprint) => {
            const option = element("option", "", `${sprint.name} · ${sprint.startDate} — ${sprint.endDate}`);
            option.value = sprint.id;
            return option;
        });
        picker.replaceChildren(newOption, ...sprints);
        picker.value = selectedId;
    }

    function renderWorkload(state) {
        const byEmployee = new Map();
        const overlapping = new Set(state.sprints.filter((sprint) => sprint.id !== state.id &&
            start.value && end.value && start.value <= end.value &&
            sprint.startDate <= end.value && start.value <= sprint.endDate).flatMap((sprint) => sprint.taskIds));
        let totalHours = 0;
        let unassigned = 0;
        let unestimated = 0;
        let includesOverlapping = false;
        for (const task of state.tasks) {
            const selected = state.selected.has(task.id);
            if ((!selected && !overlapping.has(task.id)) || (task.column || task.status) === "done") continue;
            const known = Number.isFinite(task.estimatedHours) && task.estimatedHours > 0;
            const hours = known ? task.estimatedHours : 0;
            if (selected) {
                totalHours += hours;
                if (!known) unestimated++;
            }
            if (!state.hoursRows.has(task.assigneeId)) {
                if (selected) unassigned++;
                continue;
            }
            if (!selected) includesOverlapping = true;
            const load = byEmployee.get(task.assigneeId) || { hours: 0, unestimated: 0 };
            load.hours += hours;
            if (!known) load.unestimated++;
            byEmployee.set(task.assigneeId, load);
        }

        const summary = [`Незавершённые карточки · оценено ${hoursText(totalHours)}`];
        if (unestimated) summary.push(`без оценки — ${unestimated}`);
        if (unassigned) summary.push(`без исполнителя — ${unassigned}`);
        if (includesOverlapping) summary.push("в загрузке учтены пересекающиеся спринты");
        workload.textContent = summary.join(" · ");
        for (const [id, { input, loadText, balanceText }] of state.hoursRows) {
            const load = byEmployee.get(id);
            const planned = load?.hours || 0;
            const limit = input.valueAsNumber;
            const validLimit = Number.isSafeInteger(limit * 2) && limit >= 0;
            loadText.textContent = `Загрузка ${hoursText(planned)}`;
            if (load?.unestimated) loadText.textContent += ` · без оценки — ${load.unestimated}`;
            const balance = limit - planned;
            const overloaded = validLimit && balance < 0;
            balanceText.className = overloaded ? "sprint-overload" : "";
            if (validLimit) balanceText.textContent = overloaded ? `Перегрузка на ${hoursText(-balance)}` : `Остаток ${hoursText(balance)}`;
            else balanceText.textContent = input.value ? "Укажите часы с шагом 0,5" : "Часы не заданы";
        }
    }

    function enteredHours(state) {
        return Object.fromEntries([...state.hoursRows]
            .filter(([, { input }]) => input.value !== "" || input.validity?.badInput)
            .map(([id, { input }]) => [id, input.valueAsNumber]));
    }

    function hasSavedCards(state) {
        return state.sprint?.taskIds.length === state.selected.size &&
            state.sprint.taskIds.every((id) => state.selected.has(id));
    }

    function renderBacklogAction(state) {
        backlogButton.hidden = !state.sprint?.taskIds.length;
        backlogButton.disabled = state.saving || !hasSavedCards(state) ||
            !state.tasks.some((task) => state.selected.has(task.id) && task.column !== "backlog");
    }

    function hasSavedPlanningInputs(state) {
        const sprint = state.sprint;
        if (!hasSavedCards(state) || sprint.startDate !== start.value || sprint.endDate !== end.value) return false;
        const hours = Object.entries(enteredHours(state));
        const savedHours = sprint.availability || {};
        return hours.length === Object.keys(savedHours).length && hours.every(([id, value]) => savedHours[id] === value);
    }

    function resetAssignment(state) {
        state.proposal = null;
        assignmentResult.hidden = true;
        const saved = hasSavedPlanningInputs(state);
        previewButton.disabled = !saved || !assignmentTask.value;
        batchButton.disabled = !saved;
        assignmentStatus.textContent = saved ? "" : "Сохраните состав и часы спринта перед подбором.";
    }

    function renderAssignment(state) {
        const previous = assignmentTask.value;
        const tasks = state.tasks.filter((task) => state.selected.has(task.id) &&
            (task.branch || task.confirmedAt) && (task.column || task.status) !== "done");
        assignment.hidden = tasks.length === 0;
        batchButton.hidden = !tasks.some((task) => !task.assigneeId);
        assignmentTask.replaceChildren(...tasks.map((task) => {
            const option = element("option", "", task.title);
            option.value = task.id;
            return option;
        }));
        assignmentTask.value = tasks.find((task) => task.id === previous)?.id || tasks[0]?.id || "";
        resetAssignment(state);
    }

    function renderAvailability(state) {
        const hours = state.sprint?.availability || {};
        state.hoursRows = new Map();
        availability.replaceChildren();
        for (const employee of state.employees) {
            const row = element("div", "sprint-hours");
            const label = element("label", "draft-field sprint-hours-field", employee.name);
            const input = element("input");
            input.type = "number";
            input.min = "0";
            input.step = "0.5";
            input.value = hours[employee.id] ?? "";
            input.addEventListener("input", () => {
                renderWorkload(state);
                resetAssignment(state);
            });
            label.appendChild(input);
            row.appendChild(label);
            const details = element("p", "sprint-hours-load");
            const loadText = element("span");
            const balanceText = element("span");
            details.appendChild(loadText);
            details.appendChild(balanceText);
            row.appendChild(details);
            availability.appendChild(row);
            state.hoursRows.set(employee.id, { input, loadText, balanceText });
        }
        renderWorkload(state);
    }

    function edit(state, id) {
        state.sprint = state.sprints.find((sprint) => sprint.id === id);
        state.id = state.sprint?.id || crypto.randomUUID();
        state.selected = new Set(state.sprint?.taskIds);
        name.value = state.sprint?.name || "";
        start.value = state.sprint?.startDate || "";
        end.value = state.sprint?.endDate || "";
        status.textContent = "";
        cards.replaceChildren();
        if (state.tasks.length === 0) cards.appendChild(element("p", "", "В проекте пока нет карточек."));
        for (const task of state.tasks) {
            const label = element("label", "sprint-card");
            const checkbox = element("input");
            checkbox.type = "checkbox";
            checkbox.checked = state.selected.has(task.id);
            checkbox.addEventListener("change", () => {
                if (checkbox.checked) state.selected.add(task.id);
                else state.selected.delete(task.id);
                renderWorkload(state);
                renderAssignment(state);
                renderBacklogAction(state);
            });
            label.appendChild(checkbox);
            label.appendChild(element("span", "", task.title));
            cards.appendChild(label);
        }
        renderAvailability(state);
        renderAssignment(state);
        renderBacklogAction(state);
    }

    byId("openSprints").addEventListener("click", async () => {
        const project = currentProject();
        if (!project || project.archived || dialog.open) return;
        const state = { projectId: project.id, saving: false };
        view = state;
        content.hidden = true;
        picker.disabled = false;
        fields.disabled = false;
        status.textContent = "Загружаем спринты…";
        dialog.showModal();
        try {
            const query = `?projectId=${encodeURIComponent(state.projectId)}`;
            const [{ sprints }, { tasks }, employees] = await Promise.all([
                api("/api/sprints" + query), api("/api/tasks" + query), api("/api/employees")
            ]);
            if (!isCurrent(state)) return;
            Object.assign(state, { sprints, tasks, employees });
            const selectedId = sprints[0]?.id || "";
            renderPicker(state, selectedId);
            edit(state, selectedId);
            content.hidden = false;
            picker.focus();
        } catch (error) {
            if (isCurrent(state)) status.textContent = error.message;
        }
    });
    byId("closeSprints").addEventListener("click", () => dialog.close());
    picker.addEventListener("change", () => edit(view, picker.value));
    for (const input of [start, end]) {
        input.addEventListener("input", () => {
            if (!isCurrent(view)) return;
            renderWorkload(view);
            resetAssignment(view);
        });
    }
    batchButton.addEventListener("click", () => {
        const state = view;
        if (!isCurrent(state) || state.saving || !hasSavedPlanningInputs(state)) return;
        return openSprintPlan({ projectId: state.projectId, sprintId: state.sprint.id, parent: dialog, opener: batchButton });
    });
    backlogButton.addEventListener("click", async () => {
        const state = view;
        if (!isCurrent(state) || state.saving || backlogButton.hidden || backlogButton.disabled) return;
        state.saving = true;
        picker.disabled = true;
        fields.disabled = true;
        status.textContent = "Перемещаем карточки в Backlog…";
        try {
            const { moved, taskIds } = await api("/api/sprints/" + encodeURIComponent(state.sprint.id) + "/backlog", {
                method: "POST",
                body: JSON.stringify({ projectId: state.projectId, sprintRevision: state.sprint.revision })
            });
            if (isCurrent(state)) {
                const movedIds = new Set(taskIds);
                state.tasks = state.tasks.map((task) => movedIds.has(task.id) ? { ...task, column: "backlog" } : task);
                renderWorkload(state);
                renderAssignment(state);
                status.textContent = moved ? `Перемещено карточек — ${moved}.` : "Карточки уже в Backlog.";
            }
            if (currentProject()?.id === state.projectId) await refreshBoard({ background: true }).catch(() => {});
        } catch (error) {
            if (isCurrent(state)) status.textContent = error.message;
        } finally {
            state.saving = false;
            if (isCurrent(state)) {
                picker.disabled = false;
                fields.disabled = false;
                renderBacklogAction(state);
            }
        }
    });
    assignmentTask.addEventListener("change", () => resetAssignment(view));
    assignmentEmployee.addEventListener("change", () => {
        applyButton.disabled = assignmentEmployee.value === view.proposal?.task.assigneeId;
    });
    previewButton.addEventListener("click", async () => {
        const state = view;
        if (!isCurrent(state) || state.saving || previewButton.disabled) return;
        const task = state.tasks.find((item) => item.id === assignmentTask.value);
        const context = { sprintId: state.sprint.id, sprintRevision: state.sprint.revision, expectedRevision: task.editRevision || 0 };
        const proposal = { task, context };
        state.proposal = proposal;
        previewButton.disabled = true;
        assignmentResult.hidden = true;
        assignmentStatus.textContent = "Проверяем компетенции и часы…";
        try {
            const preview = await api("/api/tasks/" + encodeURIComponent(task.id) + "/assignment-preview", {
                method: "POST", body: JSON.stringify({ ...context, projectId: state.projectId })
            });
            if (!isCurrent(state) || state.proposal !== proposal) return;
            const candidates = preview.candidates.filter((candidate) => candidate.eligible);
            if (!candidates.length) {
                assignmentStatus.textContent = preview.ready
                    ? "Нет исполнителя с нужными компетенциями и достаточным подтверждённым временем."
                    : "Укажите оценку и компетенции в карточке перед подбором.";
                return;
            }
            assignmentEmployee.replaceChildren(...candidates.map((candidate) => {
                const remaining = candidate.capacity - candidate.projectedHours;
                const current = candidate.employeeId === task.assigneeId ? " · назначен" : "";
                const option = element("option", "", `${candidate.name} · останется ${hoursText(remaining)}${current}`);
                option.value = candidate.employeeId;
                return option;
            }));
            assignmentEmployee.value = preview.recommendedId;
            assignmentStatus.textContent = `На карточку нужно ${hoursText(preview.estimatedHours)}.`;
            applyButton.disabled = assignmentEmployee.value === task.assigneeId;
            assignmentResult.hidden = false;
        } catch (error) {
            if (isCurrent(state) && state.proposal === proposal) assignmentStatus.textContent = error.message;
        } finally {
            if (isCurrent(state) && state.proposal === proposal) previewButton.disabled = false;
        }
    });
    applyButton.addEventListener("click", async () => {
        const state = view;
        const proposal = state?.proposal;
        if (!isCurrent(state) || state.saving || !proposal || assignmentResult.hidden || applyButton.disabled) return;
        state.saving = true;
        picker.disabled = true;
        fields.disabled = true;
        assignmentStatus.textContent = "Сохраняем назначение…";
        try {
            const { task } = await api("/api/tasks/" + encodeURIComponent(proposal.task.id), {
                method: "PATCH", body: JSON.stringify({
                    ...proposal.context, assigneeId: assignmentEmployee.value, assignmentMode: "recommended"
                })
            });
            if (isCurrent(state)) {
                state.tasks = state.tasks.map((item) => item.id === task.id ? task : item);
                renderWorkload(state);
                renderAssignment(state);
                assignmentStatus.textContent = "Исполнитель назначен.";
            }
            if (currentProject()?.id === state.projectId) await refreshBoard({ background: true }).catch(() => {});
        } catch (error) {
            if (isCurrent(state)) {
                resetAssignment(state);
                assignmentStatus.textContent = error.message;
            }
        } finally {
            state.saving = false;
            if (isCurrent(state)) {
                picker.disabled = false;
                fields.disabled = false;
            }
        }
    });
    byId("sprintForm").addEventListener("submit", async (event) => {
        event.preventDefault();
        const state = view;
        if (!state?.selected || !isCurrent(state) || state.saving) return;
        const body = {
            projectId: state.projectId, name: name.value.trim(),
            startDate: start.value, endDate: end.value, taskIds: [...state.selected],
            availability: enteredHours(state),
            ...(state.sprint ? { expectedRevision: state.sprint.revision } : { id: state.id })
        };
        state.saving = true;
        picker.disabled = true;
        fields.disabled = true;
        status.textContent = "Сохраняем спринт…";
        try {
            const path = state.sprint ? "/api/sprints/" + state.id : "/api/sprints";
            const { sprint } = await api(path, { method: state.sprint ? "PATCH" : "POST", body: JSON.stringify(body) });
            if (!isCurrent(state)) return;
            state.sprints = [sprint, ...state.sprints.filter((item) => item.id !== sprint.id)];
            renderPicker(state, sprint.id);
            edit(state, sprint.id);
            status.textContent = "Спринт сохранён.";
        } catch (error) {
            if (isCurrent(state)) status.textContent = error.message;
        } finally {
            state.saving = false;
            if (isCurrent(state)) {
                picker.disabled = false;
                fields.disabled = false;
            }
        }
    });
}
