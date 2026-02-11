"use strict";

let commentsTab = null;
let commentsDashboard = null;


const state = {
    listing: null,
    selectionChangedEventId: null,
    ids: null
};

async function OnNewShellUI(shellUI) {
    shellUI.Events.Register(MFiles.Event.NewShellFrame, OnNewNormalShellFrame);
}

async function OnNewNormalShellFrame(shellFrame) {
    shellFrame.Events.Register(MFiles.Event.Started, async () => {

        // 1. Preluăm ID-urile de la VAF (GetAppStructureConfig)
        try {
            const response = await shellFrame.ShellUI.Vault.VaultExtensionMethodsOperations.RunExtensionMethod({
                method_name: "GetAppStructureConfig",
                input: ""
            });
            state.ids = JSON.parse(response.output);
        } catch (e) {
            console.error("GetAppStructureConfig failed:", e);
        }

        // 2. Adăugăm tab-ul exact ca în exemplul tău
        commentsTab = await shellFrame.RightPane.AddTab(
            "comments-tab",
            "Comments",
            "_first"
        );
        await commentsTab.SetVisible(false);

        // 3. Gestionăm Listing-ul și evenimentele (Copy-Paste din modelul tău)
        shellFrame.Events.Register(MFiles.Event.NewShellListing, (listing) => {
            if (state.selectionChangedEventId && state.listing && state.listing.Events) {
                try {
                    state.listing.Events.Unregister(state.selectionChangedEventId);
                } catch (error) {
                    console.error("Failed to unregister event:", error);
                }
            }

            state.listing = listing;

            state.selectionChangedEventId = listing.Events.Register(
                MFiles.Event.SelectionChanged,
                async (selectedItems) => {
                    await HandleCommentsSelectionChanged(shellFrame, selectedItems);
                }
            );
        });
    });
}

async function HandleCommentsSelectionChanged(shellFrame, selectedItems) {
    // 1. Verificare de bază
    if (!selectedItems || selectedItems.Count !== 1 || !state.ids) {
        return hideCommentsDashboard();
    }

    try {
        // 2. Luăm datele prin gRPC (metoda găsită de tine)
        const result = await selectedItems.GetObjectVersionsAndProperties();

        // Verificăm dacă avem properties valide (nu este view sau alt tip de selecție)
        if (!result.properties || result.properties.length === 0) {
            return hideCommentsDashboard();
        }

        const propList = result.properties[0].value;

        // 3. Extragem ID-urile curent (Clasă, Workflow și State)
        const classProp = propList.find(p => p.property_def === 100);
        const wfProp = propList.find(p => p.property_def === 38);
        const stateProp = propList.find(p => p.property_def === 39);

        const currentClass = classProp?.value?.data?.lookup?.value_list_item_info?.obj_id?.item_id?.internal_id || -1;
        const currentWorkflow = wfProp?.value?.data?.lookup?.value_list_item_info?.obj_id?.item_id?.internal_id || -1;
        const currentState = stateProp?.value?.data?.lookup?.value_list_item_info?.obj_id?.item_id?.internal_id || -1;

        // Check if config is missing
        if (!state.ids) {
            return hideCommentsDashboard();
        }

        // 4. Referințe scurte către ID-urile din config (venite din C#)
        const c = state.ids.CommentClasses;
        const w = state.ids.CommentsWorkflows;

        // 5. Verificăm condițiile tale (Working Copy & Released)
        let isMatch = false;

        // Working Copy Conditions
        if (currentClass === c.QualityDocumentClassId && currentWorkflow === w.ControlledDocumentProcessingWfId) isMatch = true;
        if (currentClass === c.RecordedIssueDocumentClassId && currentWorkflow === w.ControlledDocumentProcessingWfId) isMatch = true;
        if (currentClass === c.AuditPlanDocumentClassId && currentWorkflow === w.ControlledDocumentProcessingWfId) isMatch = true;
        if (currentClass === c.CapaClassId && currentWorkflow === w.CapaDocumentProcessingWfId) isMatch = true;
        if (currentClass === c.ControlledTemplateWorkingCopyClassId && currentWorkflow === w.ControlledTemplateProcessingWfId) isMatch = true;

        // Released conditions
        if (currentClass === c.QualityDocumentClassId && currentWorkflow === w.ControlledDocumentReleasedWfId) isMatch = true;
        if (currentClass === c.RecordedIssueDocumentClassId && currentWorkflow === w.ControlledDocumentReleasedWfId) isMatch = true;
        if (currentClass === c.AuditPlanDocumentClassId && currentWorkflow === w.ControlledDocumentReleasedWfId) isMatch = true;
        if (currentClass === c.CapaClassId && currentWorkflow === w.ControlledDocumentReleasedWfId) isMatch = true;
        if (currentClass === c.ControlledTemplateWorkingCopyClassId && currentWorkflow === w.ControlledTemplateReleasedWfId) isMatch = true;

        // 6. Afișăm sau ascundem
        if (isMatch) {
            // Extract CurrentUserId from config (comes from VAF)
            const currentUserId = state.ids.CurrentUserId ?? -1;
            return showCommentsDashboard(shellFrame, result.objects[0], currentClass, currentWorkflow, currentState, currentUserId);
        }

    } catch (e) {
        shellFrame.ShowMessage("ERROR in HandleCommentsSelectionChanged: " + e.message);
    }

    return hideCommentsDashboard();
}

async function showCommentsDashboard(shellFrame, objVer, currentClass, currentWorkflow, currentState, currentUserId) {
    if (!commentsTab) return;

    const objRef = {
        type: objVer.object_info.obj_id.type,
        id: objVer.object_info.obj_id.item_id.internal_id,
        version: objVer.version_info.version.internal_version
    };

    const cd = {
        Object: objRef,
        ConfigIds: state.ids,
        SelectionInfo: { ClassId: currentClass, WorkflowId: currentWorkflow, StateId: currentState, CurrentUserId: currentUserId }
    };

    try {
        if (!commentsDashboard) {
            // 1st time -> create iframe
            commentsDashboard = await commentsTab.ShowDashboard("comments-dashboard", cd);
        } else {
            // next times -> update same iframe
            await commentsDashboard.UpdateCustomData(cd);
        }

        await commentsTab.SetVisible(true);
        await commentsTab.Select();
    } catch (e) {
        console.error("[Comments] showCommentsDashboard error:", e);
    }
}

function hideCommentsDashboard() {
    if (commentsTab) {
        commentsTab.SetVisible(false);
    }
}
