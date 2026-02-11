"use strict";

/**
 * Comments dashboard - UIX v2 + Kendo UI for jQuery
 * - Receives CustomData from shellui via ShowDashboard (first time) + UpdateCustomData (next times)
 * - Uses dashboard.Events.Register(MFiles.Event.CustomDataChanged, ...) to react to selection changes
 * - Calls VAF extension methods via VaultExtensionMethodsOperations.RunExtensionMethod
 */

// DEBUG MODE: Set to false to hide debug trace
const DEBUG_MODE = false;

let _uiInitialized = false;
let _customDataHandlerRegistered = false;

let _lastKey = "";
let _reloadInFlight = false;
let _reloadQueued = false;

const Methods = {
    GetAll: "GetAllCommentsForObject",
    Create: "CreateComment",
    Update: "UpdateComment",
    HandleAction: "HandleCommentAction"  // Single method for Approve/Reject/Postpone
};

const State = {
    dashboard: null,
    vault: null,
    obj: null,            // { type, id, version }
    selectionInfo: null,  // { ClassId, WorkflowId, StateId }
    configIds: null,
    comments: [],
    currentUserId: -1,
    isWorkingCopy: false,
    isReleasedInEditState: false,
    currentEditCommentId: null
};

let ui = {
    tabs: null,
    wnd: null,
    grids: {},
    currentEdit: null
};

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, m => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    }[m]));
}

function getObjKey() {
    const o = State.obj;
    if (!o) return "";
    const c = State.selectionInfo?.ClassId ?? -1;
    const w = State.selectionInfo?.WorkflowId ?? -1;
    return `${o.type}:${o.id}:${o.version}|c=${c}|w=${w}`;
}

async function OnNewDashboard(dashboard) {
    try {
        State.dashboard = dashboard;

        // Get Vault (UIX v2 uses ShellFrame.ShellUI.Vault)
        if (dashboard.ShellFrame && dashboard.ShellFrame.ShellUI && dashboard.ShellFrame.ShellUI.Vault) {
            State.vault = dashboard.ShellFrame.ShellUI.Vault;
        } else if (dashboard.Vault) {
            State.vault = dashboard.Vault;
        } else if (window.MFiles && window.MFiles.Vault) {
            State.vault = window.MFiles.Vault;
        }

        // Apply initial custom data (includes CurrentUserId from VAF)
        applyCustomData(dashboard.CustomData);

        // Init UI only once (important!)
        if (!_uiInitialized) {
            _uiInitialized = true;
            initKendo();
        }

        // Register CustomDataChanged only once
        if (!_customDataHandlerRegistered) {
            _customDataHandlerRegistered = true;

            try {
                dashboard.Events.Register(MFiles.Event.CustomDataChanged, async () => {
                    applyCustomData(dashboard.CustomData);
                    await reloadAllDedup(false);
                });
            } catch (e) {
                console.warn("[Comments] CustomDataChanged event not available:", e);
            }
        }

        // Initial load (dedup)
        await reloadAllDedup(false);

    } catch (e) {
        document.body.innerHTML = `<div style="background:red;color:white;padding:20px;">ERROR: ${e.message}</div>`;
        console.error("[Comments] OnNewDashboard error:", e);
    }
}

function applyCustomData(cd) {
    cd = cd || {};
    State.obj = cd.Object || cd.object || null;
    State.selectionInfo = cd.SelectionInfo || null;
    State.configIds = cd.ConfigIds || null;

    // Get CurrentUserId (can come from ConfigIds or SelectionInfo)
    if (State.selectionInfo && State.selectionInfo.CurrentUserId) {
        State.currentUserId = State.selectionInfo.CurrentUserId;
        trace("Got UserID from SelectionInfo:", State.currentUserId);
    } else if (State.configIds && State.configIds.CurrentUserId) {
        State.currentUserId = State.configIds.CurrentUserId;
        trace("Got UserID from ConfigIds:", State.currentUserId);
    }

    if (!State.obj || State.obj.id == null || State.obj.version == null) {
        document.body.innerHTML =
            "<div style='padding:12px;color:#b00020'>Missing CustomData.Object {type,id,version}</div>";
        return;
    }

    // Determine UI mode based on workflow and state
    determineUIMode();
}

function determineUIMode() {
    if (!State.configIds || !State.selectionInfo) {
        State.isWorkingCopy = false;
        State.isReleasedInEditState = false;
        return;
    }

    const currentClass = State.selectionInfo.ClassId ?? -1;
    const currentWorkflow = State.selectionInfo.WorkflowId ?? -1;
    const currentState = State.selectionInfo.StateId ?? -1;

    const c = State.configIds.CommentClasses;
    const w = State.configIds.CommentsWorkflows;
    const s = State.configIds.CommentsStates || {}; // May be undefined

    // Check if Working Copy
    const workingCopyWorkflows = [
        w.ControlledDocumentProcessingWfId,
        w.CapaDocumentProcessingWfId,
        w.ControlledTemplateProcessingWfId
    ];

    const releasedWorkflows = [
        w.ControlledDocumentReleasedWfId,
        w.ControlledTemplateReleasedWfId
    ];

    State.isWorkingCopy = workingCopyWorkflows.includes(currentWorkflow);

    // Check if Released document in Effective or ForLearning state
    // If CommentsStates are available, use them; otherwise assume all released docs can edit
    let allowEditStates = [];
    if (s.EffectiveStateId && s.ForLearningStateId) {
        allowEditStates = [s.EffectiveStateId, s.ForLearningStateId];
    }

    // If no state IDs from config, allow edit for ALL released documents (fallback)
    const isReleased = releasedWorkflows.includes(currentWorkflow);
    if (allowEditStates.length > 0) {
        State.isReleasedInEditState = isReleased && allowEditStates.includes(currentState);
    } else {
        // Fallback: all released docs can add/edit comments
        State.isReleasedInEditState = isReleased;
    }

    // Debug info
    trace("determineUIMode:", {
        currentClass,
        currentWorkflow,
        currentState,
        isWorkingCopy: State.isWorkingCopy,
        isReleasedInEditState: State.isReleasedInEditState,
        workingCopyWorkflows,
        releasedWorkflows,
        allowEditStates
    });

    // Update UI visibility
    updateUIVisibility();
}

function updateUIVisibility() {
    const commentForm = document.getElementById('commentForm');
    const workingCopyUI = document.getElementById('workingCopyUI');
    const releasedUI = document.getElementById('releasedUI');

    if (State.isWorkingCopy) {
        // Working Copy: show tabs (Pending, Approved, Rejected, Postponed)
        commentForm.style.display = 'none';
        workingCopyUI.style.display = 'block';
        releasedUI.style.display = 'none';
    } else if (State.isReleasedInEditState) {
        // Released in Effective/ForLearning: show form + simple list
        commentForm.style.display = 'block';
        workingCopyUI.style.display = 'none';
        releasedUI.style.display = 'block';
    } else {
        // Released but not in edit state: only show simple list
        commentForm.style.display = 'none';
        workingCopyUI.style.display = 'none';
        releasedUI.style.display = 'block';
    }
}

async function reloadAllDedup(force) {
    const key = getObjKey();
    if (!key) return;

    // Skip if same key and not forced
    if (!force && key === _lastKey) return;

    _lastKey = key;

    // Serialize reloads
    if (_reloadInFlight) {
        _reloadQueued = true;
        return;
    }

    _reloadInFlight = true;
    try {
        await reloadAll();
    } finally {
        _reloadInFlight = false;

        if (_reloadQueued) {
            _reloadQueued = false;
            // reload once more if queued (do not force; key already updated)
            await reloadAll();
        }
    }
}

function initKendo() {
    // Show/hide debug elements based on DEBUG_MODE
    if (!DEBUG_MODE) {
        $("#btnToggleDebug").hide();
        $("#trace").hide();
    } else {
        $("#btnToggleDebug").show();
    }

    // Initialize search boxes
    $("#txtSearch").kendoTextBox();
    $("#txtSearchReleased").kendoTextBox();

    // Initialize tabs for Working Copy UI
    ui.tabs = $("#tabs").kendoTabStrip({ animation: false }).data("kendoTabStrip");
    ui.tabs.select(0); // Select first tab (Pending) by default

    // Initialize modal window (keep for backward compatibility if needed)
    ui.wnd = $("#wndEditor").kendoWindow({
        title: "Comment",
        modal: true,
        visible: false,
        resizable: false,
        width: 560
    }).data("kendoWindow");

    $("#edSection").kendoTextBox();
    $("#edPage").kendoNumericTextBox({ format: "n0", decimals: 0, min: 0 });

    $("#btnCancel").kendoButton({ click: () => ui.wnd.close() });

    // Modal editor handlers (keep for backward compatibility)
    $("#btnSave").off("click").on("click", async () => {
        await saveEditor();
    });

    $("#frmEditor").off("submit").on("submit", async (e) => {
        e.preventDefault();
        await saveEditor();
    });

    // Add/Edit form handlers
    $("#frmAddComment").off("submit").on("submit", async (e) => {
        e.preventDefault();
        await submitCommentForm();
    });

    $("#btnSaveEdit").off("click").on("click", async () => {
        await submitCommentForm();
    });

    $("#btnCancelEdit").off("click").on("click", () => {
        exitEditMode();
    });

    // Debug toggle button
    $("#btnToggleDebug").off("click").on("click", function() {
        const $trace = $("#trace");
        const $btn = $(this);
        if ($trace.is(":visible")) {
            $trace.hide();
            $btn.text("Show Debug");
        } else {
            $trace.show();
            $btn.text("Hide Debug");
        }
    });

    // Search for Working Copy grids
    $("#txtSearch").off("input").on("input", function () {
        const val = $(this).val();
        const g = getActiveGrid();
        if (!g) return;

        if (!val) {
            g.dataSource.filter({});
            return;
        }

        g.dataSource.filter({
            logic: "or",
            filters: [
                { field: "CommentText", operator: "contains", value: val },
                { field: "Initiator", operator: "contains", value: val },
                { field: "Section", operator: "contains", value: val }
            ]
        });
    });

    // Search for Released grid
    $("#txtSearchReleased").off("input").on("input", function () {
        const val = $(this).val();
        if (!ui.grids.released) return;

        if (!val) {
            ui.grids.released.dataSource.filter({});
            return;
        }

        ui.grids.released.dataSource.filter({
            logic: "or",
            filters: [
                { field: "CommentText", operator: "contains", value: val },
                { field: "Initiator", operator: "contains", value: val },
                { field: "Section", operator: "contains", value: val }
            ]
        });
    });

    // Create grids for Working Copy (with Approve/Reject/Postpone buttons in all tabs)
    ui.grids.pending = createGrid("#gridPending", true);
    ui.grids.approved = createGrid("#gridApproved", true);
    ui.grids.rejected = createGrid("#gridRejected", true);
    ui.grids.postponed = createGrid("#gridPostponed", true);

    // Create grid for Released documents (with Edit button only)
    ui.grids.released = createGrid("#gridReleased", false, true);
}

function getActiveGrid() {
    const idx = ui.tabs.select().index();
    if (idx === 0) return ui.grids.pending;
    if (idx === 1) return ui.grids.approved;
    if (idx === 2) return ui.grids.rejected;
    if (idx === 3) return ui.grids.postponed;
    return null;
}

function createGrid(selector, withResolveActions, isReleasedMode = false) {
    // Adjust grid height based on debug mode (more space when debug is off)
    const gridHeight = DEBUG_MODE ? 520 : 650;

    const grid = $(selector).kendoGrid({
        dataSource: { data: [], pageSize: 15 },
        pageable: true,
        sortable: true,
        filterable: true,
        height: gridHeight,
        selectable: "row",
        columns: [
            { field: "CommentNo", title: "#", width: 70 },
            { field: "Initiator", title: "Initiator", width: 170 },
            { field: "Section", title: "Section", width: 120 },
            { field: "Page", title: "Page", width: 80 },
            { field: "CommentText", title: "Comment" },
            // Add Status column only for Released mode
            ...(isReleasedMode ? [{
                field: "CommentStateText",
                title: "Status",
                width: 110,
                template: (item) => statusBadgeTemplate(item)
            }] : []),
            {
                title: "Actions",
                width: withResolveActions ? 120 : 100,
                template: (item) => actionTemplate(item, withResolveActions, isReleasedMode)
            }
        ],
        dataBound: () => bindGridActions(selector),
        change: function(e) {
            // When user clicks on a row, open comment in popup
            const selectedRows = this.select();
            if (selectedRows.length > 0) {
                const dataItem = this.dataItem(selectedRows[0]);
                if (dataItem) {
                    openEditor(dataItem);
                }
            }
        }
    }).data("kendoGrid");

    return grid;
}

function statusBadgeTemplate(item) {
    const state = String(item.CommentStateText || "").trim().toLowerCase();
    let color = "";
    let bgColor = "";
    let badgeText = item.CommentStateText || "Unknown";

    switch(state) {
        case "approved":
            color = "#1e7e34";
            bgColor = "#d4edda";
            break;
        case "rejected":
            color = "#c82333";
            bgColor = "#f8d7da";
            break;
        case "postponed":
            color = "#d39e00";
            bgColor = "#fff3cd";
            break;
        case "pending":
            color = "#004085";
            bgColor = "#cce5ff";
            break;
        default:
            color = "#383838";
            bgColor = "#e0e0e0";
    }

    return `<span style="display:inline-block; padding:2px 8px; font-size:11px; font-weight:600; border-radius:12px; background-color:${bgColor}; color:${color};">${badgeText}</span>`;
}

function actionTemplate(item, withResolveActions, isReleasedMode = false) {
    let buttons = '';

    if (isReleasedMode) {
        // Released mode: show Edit button for Pending comments
        const isPending = String(item.CommentStateText || "").trim().toLowerCase() === "pending";

        // If we have UserID, check authorship; otherwise show Edit for all Pending
        let showEdit;
        if (State.currentUserId > 0) {
            const isAuthor = item.InitiatorUserId === State.currentUserId;
            showEdit = State.isReleasedInEditState && isAuthor && isPending;
        } else {
            // Fallback: show Edit for all Pending comments if in Released edit state
            showEdit = State.isReleasedInEditState && isPending;
        }

        if (showEdit) {
            const editBtn = `<button class="k-button k-button-md k-button-solid k-button-solid-info k-rounded-md btn-edit-inline" data-id="${item.CommentId}">Edit</button>`;
            buttons = editBtn;
        }
    } else if (withResolveActions) {
        // Working Copy mode: show Approve/Reject/Postpone for authors
        const isAuthor = item.Authors && item.Authors.some(a => a.AuthorUserId === State.currentUserId);

        if (isAuthor) {
            // Get current state to disable the corresponding button
            const currentState = String(item.CommentStateText || "").trim().toLowerCase();
            const isApproved = currentState === "approved";
            const isRejected = currentState === "rejected";
            const isPostponed = currentState === "postponed";

            // All buttons always visible, but current state button is disabled and styled differently
            const approveBtn = `<button class="k-button k-button-md k-button-solid-success k-rounded-md btn-approve" data-id="${item.CommentId}"
                style="display:block; width:100%; margin-bottom:4px; ${isApproved ? 'opacity:0.6; cursor:not-allowed;' : ''}"
                ${isApproved ? 'disabled' : ''}>Approve</button>`;

            const rejectBtn = `<button class="k-button k-button-md k-button-solid-error k-rounded-md btn-reject" data-id="${item.CommentId}"
                style="display:block; width:100%; margin-bottom:4px; ${isRejected ? 'opacity:0.6; cursor:not-allowed;' : ''}"
                ${isRejected ? 'disabled' : ''}>Reject</button>`;

            const postponeBtn = `<button class="k-button k-button-md k-button-solid k-button-solid-warning k-rounded-md btn-postpone" data-id="${item.CommentId}"
                style="display:block; width:100%; ${isPostponed ? 'opacity:0.6; cursor:not-allowed;' : ''}"
                ${isPostponed ? 'disabled' : ''}>Postpone</button>`;

            buttons = approveBtn + rejectBtn + postponeBtn;
        }
    }

    // If no buttons, show a hyphen or nothing
    if (!buttons) {
        return '<div style="color:#999; text-align:center;">—</div>';
    }

    return `<div style="display:flex; flex-direction:column; gap:0; justify-content:center; align-items:stretch;">${buttons}</div>`;
}

function bindGridActions(gridSelector) {
    const $root = $(gridSelector).closest(".k-grid");

    // Edit button in modal (for Working Copy - if we ever add it)
    $root.off("click", ".btn-edit").on("click", ".btn-edit", function () {
        openEditor(findComment($(this).data("id")));
    });

    // Edit button inline (for Released documents)
    $root.off("click", ".btn-edit-inline").on("click", ".btn-edit-inline", function () {
        const comment = findComment($(this).data("id"));
        if (comment) {
            openEditor(comment); // Open in popup modal
        }
    });

    $root.off("click", ".btn-approve").on("click", ".btn-approve", async function () {
        const commentId = $(this).data("id");
        trace(`DEBUG: Approve clicked for CommentId=${commentId}`);
        await confirmAndRun("Approve this comment?", Methods.HandleAction, {
            CommentId: commentId,
            Action: 'Approve',
            ObjectId: State.obj.id
        });
    });

    $root.off("click", ".btn-reject").on("click", ".btn-reject", async function () {
        const commentId = $(this).data("id");
        trace(`DEBUG: Reject clicked for CommentId=${commentId}`);
        await confirmAndRun("Reject this comment?", Methods.HandleAction, {
            CommentId: commentId,
            Action: 'Reject',
            ObjectId: State.obj.id
        });
    });

    $root.off("click", ".btn-postpone").on("click", ".btn-postpone", async function () {
        const commentId = $(this).data("id");
        trace(`DEBUG: Postpone clicked for CommentId=${commentId}`);
        await confirmAndRun("Postpone this comment?", Methods.HandleAction, {
            CommentId: commentId,
            Action: 'Postpone',
            ObjectId: State.obj.id
        });
    });
}

function findComment(id) {
    return (State.comments || []).find(c => c.CommentId === id) || null;
}

function enterEditMode(comment) {
    if (!comment) return;

    State.currentEditCommentId = comment.CommentId;

    $("#txtComment").val(comment.CommentText || "");
    $("#txtSection").val(comment.Section || "");
    $("#txtPage").val(comment.Page ?? "");

    $("#btnSubmitComment").hide();
    $("#btnSaveEdit").show();
    $("#btnCancelEdit").show();

    document.getElementById('commentForm').querySelector('h3').textContent = `Edit Comment #${comment.CommentNo}`;
}

function exitEditMode() {
    State.currentEditCommentId = null;

    $("#txtComment").val("");
    $("#txtSection").val("");
    $("#txtPage").val("");

    $("#btnSubmitComment").show();
    $("#btnSaveEdit").hide();
    $("#btnCancelEdit").hide();

    document.getElementById('commentForm').querySelector('h3').textContent = "Add Comment";
}

async function submitCommentForm() {
    try {
        const text = ($("#txtComment").val() || "").trim();
        if (!text) {
            try { await kendo.alert("Please enter comment text."); } catch {}
            return;
        }

        const section = $("#txtSection").val() || "";
        const page = parseInt($("#txtPage").val()) || null;

        const btn = State.currentEditCommentId ? $("#btnSaveEdit") : $("#btnSubmitComment");
        btn.prop("disabled", true);

        showLoader(State.currentEditCommentId ? "Updating comment..." : "Creating comment...");

        if (!State.currentEditCommentId) {
            // Create new comment
            await runVaf(Methods.Create, {
                ObjectID: State.obj.id,
                Version: State.obj.version,
                ClassID: State.selectionInfo?.ClassId ?? -1,
                WorkflowID: State.selectionInfo?.WorkflowId ?? -1,
                CommentText: text,
                CommentSection: section,
                CommentPage: page
            });
        } else {
            // Update existing comment
            await runVaf(Methods.Update, {
                CommentId: State.currentEditCommentId,
                CommentText: text,
                CommentSection: section,
                CommentPage: page
            });
        }

        exitEditMode();
        _lastKey = "";
        await reloadAllDedup(true);

    } catch (e) {
        hideLoader();
        console.error("[Comments] submitCommentForm failed:", e);
        try { await kendo.alert("Save failed. Check console / VAF response."); } catch {}
    } finally {
        $("#btnSubmitComment").prop("disabled", false);
        $("#btnSaveEdit").prop("disabled", false);
    }
}

function openEditor(comment) {
    ui.currentEdit = comment;

    $("#edText").val(comment ? comment.CommentText : "");
    $("#edSection").data("kendoTextBox").value(comment ? (comment.Section || "") : "");
    $("#edPage").data("kendoNumericTextBox").value(comment ? (comment.Page ?? null) : null);

    // Check if user can edit this comment
    // WORKAROUND: Since we can't get current UserID in UIX v2, allow editing all Pending comments in Released mode
    const isPending = comment && String(comment.CommentStateText || "").trim().toLowerCase() === "pending";

    // If we have UserID, check authorship; otherwise allow edit for all Pending
    let canEdit;
    if (State.currentUserId > 0) {
        const isAuthor = comment && comment.InitiatorUserId === State.currentUserId;
        canEdit = comment && isAuthor && isPending && State.isReleasedInEditState;
    } else {
        // Fallback: allow editing all Pending comments if in Released edit state
        canEdit = comment && isPending && State.isReleasedInEditState;
    }

    // Set read-only mode if user cannot edit
    $("#edText").prop("readonly", !canEdit);
    $("#edSection").data("kendoTextBox").enable(canEdit);
    $("#edPage").data("kendoNumericTextBox").enable(canEdit);

    // Show/hide buttons based on edit permission
    if (canEdit) {
        $("#btnSave").show();
        $("#btnCancel").show();
        ui.wnd.title(comment ? `Edit comment #${comment.CommentNo}` : "Add comment");
    } else {
        $("#btnSave").hide();
        $("#btnCancel").hide();
        ui.wnd.title(comment ? `View comment #${comment.CommentNo} (Read-Only)` : "Comment");
    }

    ui.wnd.center().open();
}

async function saveEditor() {
    try {
        const text = ($("#edText").val() || "").trim();
        if (!text) {
            try { kendo.alert("Please enter comment text."); } catch {}
            return;
        }

        const section = $("#edSection").data("kendoTextBox")?.value?.() ?? ($("#edSection").val() || "");
        const page = $("#edPage").data("kendoNumericTextBox")?.value?.() ?? null;

        // Disable Save to prevent double-click
        const btn = $("#btnSave").data("kendoButton");
        if (btn) btn.enable(false);
        else $("#btnSave").prop("disabled", true);

        showLoader(ui.currentEdit ? "Updating comment..." : "Creating comment...");

        if (!ui.currentEdit) {
            await runVaf(Methods.Create, {
                ObjectID: State.obj.id,
                Version: State.obj.version,
                ClassID: State.selectionInfo?.ClassId ?? -1,
                WorkflowID: State.selectionInfo?.WorkflowId ?? -1,
                CommentText: text,
                CommentSection: section,
                CommentPage: page
            });
        } else {
            await runVaf(Methods.Update, {
                CommentId: ui.currentEdit.CommentId,
                CommentText: text,
                CommentSection: section,
                CommentPage: page
            });
        }

        ui.wnd.close();

        _lastKey = "";
        await reloadAllDedup(true);

    } catch (e) {
        hideLoader();
        console.error("[Comments] saveEditor failed:", e);
        try { await kendo.alert("Save failed. Check console / VAF response."); } catch {}
    } finally {
        // Re-enable Save
        const btn = $("#btnSave").data("kendoButton");
        if (btn) btn.enable(true);
        else $("#btnSave").prop("disabled", false);
    }
}


async function confirmAndRun(msg, method, payload) {
    trace(`DEBUG: confirmAndRun called - method=${method}, payload=${JSON.stringify(payload)}`);

    // Use Kendo confirm with promise wrapper
    const confirmed = await new Promise((resolve) => {
        kendo.confirm(msg).done(() => {
            trace(`DEBUG: User clicked OK`);
            resolve(true);
        }).fail(() => {
            trace(`DEBUG: User clicked Cancel`);
            resolve(false);
        });
    });

    if (!confirmed) {
        trace(`DEBUG: User cancelled action`);
        return;
    }

    showLoader("Processing...");
    trace(`DEBUG: Calling VAF method: ${method}`);

    try {
        const result = await runVaf(method, payload);
        trace(`DEBUG: VAF result: ${JSON.stringify(result)}`);

        // Force refresh on same object
        _lastKey = "";
        await reloadAllDedup(true);
        trace(`DEBUG: Reload complete`);
    } catch (e) {
        trace(`ERROR in confirmAndRun: ${e.message || e}`);
        hideLoader();
        throw e;
    }
}

async function reloadAll() {
    showLoader("Loading comments...");

    try {
        const request = {
            ObjectID: State.obj.id,
            ObjectType: State.obj.type,
            Version: State.obj.version,
            ClassID: State.selectionInfo?.ClassId ?? -1,
            WorkflowID: State.selectionInfo?.WorkflowId ?? -1
        };

        trace("GetAllCommentsForObject request:", request);

        const { raw, json } = await runVaf(Methods.GetAll, request);

    // VAF might return { CommentsList: [...] } instead of array directly
    if (json && Array.isArray(json)) {
        State.comments = json;
    } else if (json && json.CommentsList && Array.isArray(json.CommentsList)) {
        State.comments = json.CommentsList;
    } else {
        State.comments = [];
        trace("WARNING: Unexpected response format", json);
    }

    // Normalize stateId to number (very important)
    for (const c of State.comments) {
        if (c && c.CommentStateId != null) {
            c.CommentStateId = Number(c.CommentStateId);
        }
    }

    if (State.isWorkingCopy) {
        // Working Copy: split into 4 tabs
        const pending = [], approved = [], rejected = [], postponed = [];

        for (const c of State.comments) {
            const t = String(c.CommentStateText || "").trim().toLowerCase();

            if (t === "pending") pending.push(c);
            else if (t === "approved") approved.push(c);
            else if (t === "rejected") rejected.push(c);
            else if (t === "postponed") postponed.push(c);
            else pending.push(c); // fallback
        }

        ui.grids.pending.dataSource.data(pending);
        ui.grids.approved.dataSource.data(approved);
        ui.grids.rejected.dataSource.data(rejected);
        ui.grids.postponed.dataSource.data(postponed);
    } else {
        // Released: show all comments in single grid
        if (ui.grids.released) {
            ui.grids.released.dataSource.data(State.comments);
        }
    }
    } finally {
        hideLoader();
    }
}

async function runVaf(methodName, inputObj) {
    // Optional debug (comment out when stable)
    // document.body.insertAdjacentHTML(
    //   "beforeend",
    //   `<div style="padding:4px;color:#1565c0">Calling <b>${escapeHtml(methodName)}</b> with ${escapeHtml(JSON.stringify(inputObj))}</div>`
    // );

    const resp = await State.vault.VaultExtensionMethodsOperations.RunExtensionMethod({
        method_name: methodName,
        input: JSON.stringify(inputObj || {})
    });

    const raw = resp?.output ?? "";
    try {
        return { raw, json: JSON.parse(raw) };
    } catch {
        return { raw, json: null };
    }
}

function trace(msg, obj) {
    const el = document.getElementById("trace");
    if (!el) return;
    const line = obj ? `${msg}\n${JSON.stringify(obj, null, 2)}\n` : `${msg}\n`;
    el.textContent = (line + "\n" + el.textContent).slice(0, 8000);
}

function showLoader(message = "Loading...") {
    const overlay = document.getElementById("loadingOverlay");
    if (overlay) {
        const msgEl = overlay.querySelector("div div");
        if (msgEl) msgEl.textContent = message;
        overlay.style.display = "flex";
    }
}

function hideLoader() {
    const overlay = document.getElementById("loadingOverlay");
    if (overlay) {
        overlay.style.display = "none";
    }
}

window.OnNewDashboard = OnNewDashboard;
