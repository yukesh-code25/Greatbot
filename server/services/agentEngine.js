import { Task } from "../models/Task.js";
import {activeTaskControllers, buildSynthesisPrompt, collectToolFindings, FILE_INTENT_REGEX, getToolProgressLabel, MAX_TASK_STEPS, resolveTaskAbortError, withTaskController, withTaskController} from "../data/server-assets/assets.js"
import {generateText,stepCountIs} from 'ai';
import { getLanguageModel } from "../config/aiProvider.js";
import { User } from "../models/User.js";

async function pushLatestTaskField(task, field, entry, limit){
    if(task[field].length >= limit) ask[field].shift();
    task[field].push(entry);
    await Task.updateOne({_id: task._id},{$push: { [field]: {$each:[entry], $slice: -limit }}})
}


// add a progress log entry to the task
function appenTaskLog(task, logEntry){
    return pushLatestTaskField(
        task,
        "executionLogs",
        {
            timestamps: new Date(),
            type: logEntry.type,
            toolName: logEntry.toolName || "",
            message: String(logEntry.message || "").slice(0,1000),
            details: String(logEntry.details || "").slice(0,4000) 
        },100
    )
}

// Save a browser action to the task
function logBrowserActivity(task,activity){
    return pushLatestTaskField(task, "browserActivity", {timestamps: new Date(), ...activity},60);
}

// Mark a task as failed or cancelled and save the error message
async function failTask(task, errorMsg, status = "failed"){
    const completedAt = new Date();
    const durationMs  = task.startedAt ? completedAt.getTime() - task.startedAt.getTime() : 0;
    Object.assign(task,{status, error:errorMsg, completedAt, durationMs})
    await Task.updateOne({_id: task._id}, { $set: {status, error: errorMsg, completedAt, durationMs}})
    await appenTaskLog(task, {type: status, message: errorMsg})
}

// Build the final answer from the model output or gathered tool findings
async function finalizeOutput({model,systemPrompt, userPromptContent, result, toolActivity, tools, signal, onStepLog}) {
    let finalContent = result.text || "";
    const wantsFile = FILE_INTENT_REGEX.REGEX.test(userPromptContent)

    if(!finalContent && toolActivity.length > 0){
        try {
            await onStepLog?.({type: "planning", message: "Synthesizing findings and formulating response"})
            const findingsText = collectToolFindings(result.steps).slice(-8).join("\n\n").slice(0,14000);
            const synthesisPrompt = buildSynthesisPrompt(userPromptContent,findingsText);

            const synthesisTools = wantsFile && tools.generate_report ? {generate_report: tools.generate_report} : undefined;
            const synthesisResult = await  generateText({
                model,
                system: systemPrompt || undefined,
                messages: [{role: "user", content: synthesisPrompt}],
                tools: synthesisTools,
                maxSteps: synthesisTools? 2:1,
                temperature: 0.4,
                abortSignal: signal,
            })
            if(synthesisResult.text) finalContent = synthesisResult.text;
        } catch (err) {
            console.error("[AgentEngine] Final synthesis error:",err.message)
        }
    }

    //Raw FInds Fallback: never leave the user with an empty "Task completed." If tools gathered data
    if((!finalContent || !finalContent === "Task completed." || finalContent.trim().length< 30) && toolActivity.length > 0){
        const rawFindings = collectToolFindings(result.steps, 1200).slice(-6);
        if(rawFindings > 0){
            finalContent = `## Research Summary\n\n Based on the ${toolActivity.length} tool executions during this task, here are the findings:\n\n${rawFindings.join("\n\n")}`
        }
    }
    return finalContent || 'Task completed';
}


async function runUnifiedAgentLoop({model, systemPrompt, userPromptContent, result, toolActivity, tools, signal, onStepLog,onBrowserActivity}){
    const model = getLanguageModel();
    const generatedFiles = [];
    const toolActivity = []
    const ctx = {user, bot, taskId, signal, browserSession:null, generatedFiles, onBrowserActivity}

    try {
        await onStepLog?.({ type: "planning", message: "Analyzing task instructions and tools"});
        const result = await generateText({
            model,
            system: systemPrompt || undefined,
            messages,
            tools,
            temperature: 0.4,
            stopWhen: stepCountIs(maxSteps),
            abortSignal: signal,
            onStepFinish: async ({text, toolCalls, toolResults}) => {
                if(toolCalls?.length){
                    const resultsById = Object.fromEntries((toolResults || []).map((r)=>[r.toolCallId,r]));
                    for (const tc of toolCalls){
                        const callArgs = tc.input ?? tc.args ?? {};
                        const progressMsg = getToolProgressLabel(tc.toolName, callArgs);
                        const tr = resultsById[tc.toolCallId];
                        const errStr = tr?.isError ? String(tr.output || "Tool failed") : tr?.output?.error ? String(tr.output.error): "";
                        
                        await onStepLog?.({
                            type: errStr ? "tool_error" : tc.coolName === "generate_report" ? "generating_report" : "tool_started",
                            toolName: tc.toolName,
                            message: errStr ? `${progressMsg} -- Failed:${errStr.slice(0,200)}` : progressMsg,
                            details: JSON.stringify(callArgs).slice(0,1000),
                        })
                        toolActivity.push({toolName: tc.toolName, summart: progressMsg})
                    }
                } else if(text){
                    await onStepLog?.({type: "planning", message: "Formulating final output"});

                }
            }
        })

        const finalContent = await finalizeOutput({
            model,
            systemPrompt,
            userPromptContent: messages[messages.length -1]?.content || "",
            result,
            toolActivity,
            tools,
            ctx,
            signal,
            onStepLog,
        })

        return {status: "completed", finalContent, generatedFiles, toolActivity}
    } finally {
        const session = ctx.browserSession || (await ctx.browserSessionPromise?.catch(()=>null))
        await session?.close();
    }
}

// Save final completed task result and generated files
async function completeTask(task,result){
    if (result.generatedFiles?.length) task.generatedFiles.push(...result.generatedFiles);

    const completedAt = new Date();
    const durationMs = task.startedAt ? completedAt.getTime() - task.startedAt.getTime() : 0;

    Object.assign(task, {status: "completed", finalResult: result.finalContent, completedAt, durationMs});
    await Task.updateOne({ id: task._id}, { $set: { status: "completed", finalResult: result.finalContent, completedAt, durationMs, generatedFiles: task.generatedFiles}})
    await appendTaskLog(task, {type:"completed", message:"Task completed successfully"})
}

// Background Task Runner
export async function startTaskExecution() {
    if(activeTaskControllers.has(`${String(userId)}:${String(taskId)}`)) return;

    await withTaskController(userId, taskId, async (controller)=>{
        try {
            const task = await Task.findOne({_id:taskId, userId});
            if(!task) return;

            const [bot, user] = await Promise.all([Bot.findOne({ _id: task.botId, userId}), User.findById(userId)])
            if(!bot || !user){
                await failTask(task, "Assigned bot or user not found.");
                return;
            }

            Object.assign(task, { status: "running", startedAt: new Date(), error: ""})
            await task.save()
            await appendTaskLog(task, {type:"understanding", message:"Understanding task and loading bto context"});

            const systemPrompt = buildSynthesisPrompt({bot});
            const result = await runUnifiedAgentLoop({
                user,
                bot,
                systemPrompt,
                messages: [{role: "user", content: `Tasl Title: ${task.title} \n\nInstruction:\n${task.description}`}],
                signal: controller.signal,
                taskId: task._id,
                maxSteps:MAX_TASK_STEPS,
                onStepLog:(log)=> appendTaskLog(task, log),
                onBrowserActivity: (act) => logBrowserActivity(task, act)
            })

            await completeTask(task, result)
        } catch (err) {
            const task = await Task.findOne({_id: taskId, userId}).catch(()=> null);
            if(!task) return;
            const{errMsg, status} = resolveTaskAbortError(controller.signal, err)
            await failTask(task, errMsg, status)
        }
    })
}

// AI chat reply using the recent message history
export async function runAIChat({user, bot,chatSession, UserMessage}){
    const history = (chatSession.message || []).slice(-10).map((m)=>({role: m.role, content:m.content}));
    history.push({role:"user", content: UserMessage});

    const systemPrompt = await buildSynthesisPrompt({bot});
    const result = await runUnifiedAgentLoop({user, bot, systemPrompt, messages: history, maxSteps:10});

    return {
        content: result.findContent,
        toolCalls: result.toolActivity || [],
        generatedFiles: result.generatedFiles || [],
    }
}