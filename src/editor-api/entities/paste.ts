import { Observer } from '@playcanvas/observer';
import type { EventHandle } from '@playcanvas/observer';

import type { Entity } from '../entity';
import { globals as api } from '../globals';
import { Guid } from '../guid';
import { utils } from '../utils';

const USE_BACKEND_LIMIT = 500;
const TIME_WAIT_ENTITIES = 5000;

let ASSET_PATHS: string[];
let evtMessenger: EventHandle;

type TargetAssetIndex = {
    existingIds: Set<number>;
    byPathKey: Map<string, number>;
};

/**
 * O(N) 构建当前项目资产精确路径索引，避免跨项目粘贴时 O(K * N * depth) 重复全量扫描
 */
function buildTargetAssetIndex(): TargetAssetIndex {
    const assets = api.assets.list();
    const existingIds = new Set<number>();
    const folderById = new Map<number, any>();

    for (let i = 0; i < assets.length; i++) {
        const asset = assets[i];
        const id = parseInt(asset.get('id'), 10);
        if (Number.isSafeInteger(id) && id > 0) {
            existingIds.add(id);
            if (asset.get('type') === 'folder') {
                folderById.set(id, asset);
            }
        }
    }

    const folderPathCache = new Map<number, string[] | null>();
    const resolveFolderPath = (folderId: number, visiting = new Set<number>()): string[] | null => {
        if (folderPathCache.has(folderId)) {
            return folderPathCache.get(folderId);
        }
        if (visiting.has(folderId)) {
            return null;
        }
        const folder = folderById.get(folderId);
        if (!folder) {
            folderPathCache.set(folderId, null);
            return null;
        }
        visiting.add(folderId);
        const path = folder.get('path');
        const parts: string[] = [];
        if (Array.isArray(path) && path.length) {
            const parentId = parseInt(path[path.length - 1], 10);
            const parentParts = resolveFolderPath(parentId, visiting);
            if (!parentParts) {
                folderPathCache.set(folderId, null);
                return null;
            }
            parts.push(...parentParts);
        }
        parts.push(String(folder.get('name')));
        folderPathCache.set(folderId, parts);
        return parts;
    };

    const byPathKey = new Map<string, number>();
    for (let i = 0; i < assets.length; i++) {
        const asset = assets[i];
        if (asset.get('source')) {
            continue;
        }
        const id = parseInt(asset.get('id'), 10);
        if (!Number.isSafeInteger(id) || id <= 0) {
            continue;
        }
        const type = asset.get('type');
        const path = asset.get('path');
        let parts: string[];
        if (Array.isArray(path) && path.length) {
            const parentId = parseInt(path[path.length - 1], 10);
            const parentParts = resolveFolderPath(parentId);
            if (!parentParts) {
                continue;
            }
            parts = [...parentParts, String(asset.get('name'))];
        } else {
            parts = [String(asset.get('name'))];
        }
        const key = `${type}\0${JSON.stringify(parts)}`;
        if (!byPathKey.has(key)) {
            byPathKey.set(key, id);
        }
    }

    return { existingIds, byPathKey };
}

/**
 * 跨项目未找到对应资产时保留不存在的源 ID，使编辑器组件槽位明确显示 Missing；
 * 若偶发与当前项目已有资产 ID 冲突则置 null，防止错误绑定到无关资产。
 */
function missingAssetValue(assetId: unknown, existingIds: Set<number>): number | null {
    const num = parseInt(String(assetId), 10);
    if (!Number.isSafeInteger(num) || num <= 0) {
        return null;
    }
    return existingIds.has(num) ? null : num;
}

/**
 * 基于预建索引 O(1) 尝试按精确路径 + 名称 + 类型匹配目标项目中的同名资产
 */
function remapAsset(
    assetId: unknown,
    assetsIndex: Record<string, any>,
    targetIndex: TargetAssetIndex
): number | null {
    if (!assetId) {
        return null;
    }

    const assetData = assetsIndex[String(assetId)];
    if (assetData && Array.isArray(assetData.path) && assetData.path.length && assetData.type) {
        const key = `${assetData.type}\0${JSON.stringify(assetData.path)}`;
        const matched = targetIndex.byPathKey.get(key);
        if (matched !== undefined) {
            return matched;
        }
    }

    return missingAssetValue(assetId, targetIndex.existingIds);
}

function mapEntityValue(value: any, mapping: Record<string, any>, sameProject: boolean) {
    if (!value) {
        return value;
    }
    if (sameProject) {
        return mapping[value] || value;
    }
    return mapping[value] || null;
}

function mapAssetValue(
    value: any,
    assetMapping: Record<string, any>,
    sameProject: boolean,
    existingAssetIds: Set<number>
) {
    if (value === null || value === undefined || value === 0 || value === '') {
        return value;
    }
    if (sameProject) {
        return value;
    }
    const key = String(value);
    if (Object.prototype.hasOwnProperty.call(assetMapping, key)) {
        return assetMapping[key];
    }
    return missingAssetValue(value, existingAssetIds);
}

function remapField(
    entity: Entity,
    path: string,
    mapper: (value: any) => any
) {
    utils.expandPath(entity, path, (target, expandedPath) => {
        const value = target.get(expandedPath);
        if (!value) return;

        if (Array.isArray(value)) {
            const next = value.slice();
            for (let j = 0; j < next.length; j++) {
                next[j] = mapper(next[j]);
            }
            target.set(expandedPath, next);
        } else {
            target.set(expandedPath, mapper(value));
        }
    });
}

/**
 * 递归重映射脚本属性中的 asset 与 entity 引用（安全处理 null、数组与嵌套 json schema）
 */
function remapScriptAttribute(
    assetAttr: any,
    componentAttr: any,
    entity: Entity,
    path: string,
    entityMapping: Record<string, any>,
    assetMapping: Record<string, any>,
    sameProject: boolean,
    existingAssetIds: Set<number>,
    depth = 0
) {
    if (depth > 64 || componentAttr === null || componentAttr === undefined || !assetAttr) {
        return;
    }

    if (assetAttr.array) {
        if (!Array.isArray(componentAttr)) {
            return;
        }
        const elementDef = { ...assetAttr, array: false };
        for (let i = 0; i < componentAttr.length; i++) {
            remapScriptAttribute(
                elementDef,
                componentAttr[i],
                entity,
                `${path}.${i}`,
                entityMapping,
                assetMapping,
                sameProject,
                existingAssetIds,
                depth + 1
            );
        }
        return;
    }

    if (assetAttr.type === 'asset') {
        if (sameProject) {
            return;
        }
        entity.set(path, mapAssetValue(componentAttr, assetMapping, sameProject, existingAssetIds));
    } else if (assetAttr.type === 'entity') {
        entity.set(path, mapEntityValue(componentAttr, entityMapping, sameProject));
    } else if (assetAttr.type === 'json' && Array.isArray(assetAttr.schema) && typeof componentAttr === 'object') {
        for (let i = 0; i < assetAttr.schema.length; i++) {
            const field = assetAttr.schema[i];
            if (field && Object.prototype.hasOwnProperty.call(componentAttr, field.name)) {
                remapScriptAttribute(
                    field,
                    componentAttr[field.name],
                    entity,
                    `${path}.${field.name}`,
                    entityMapping,
                    assetMapping,
                    sameProject,
                    existingAssetIds,
                    depth + 1
                );
            }
        }
    }
}

/**
 * 重映射实体的 resource_id、parent、template_ent_ids、组件资产引用及脚本属性引用
 */
function remapEntitiesAndAssets(
    entity: Entity,
    parent: Entity,
    data: Record<string, any>,
    entityMapping: Record<string, any>,
    assetMapping: Record<string, any>,
    sameProject: boolean,
    existingAssetIds: Set<number>
) {
    const resourceId = entity.get('resource_id');
    const newResourceId = entityMapping[resourceId];
    entity.set('resource_id', newResourceId);

    // 设置新 parent
    const parentId = entity.get('parent');
    if (parentId) {
        entity.set('parent', entityMapping[parentId]);
    } else {
        entity.set('parent', parent.get('resource_id'));
    }

    // 重映射模板实例关联信息
    const templateId = entity.get('template_id');
    if (templateId && !sameProject) {
        const mappedTemplateId = mapAssetValue(templateId, assetMapping, sameProject, existingAssetIds);
        if (mappedTemplateId === null) {
            // 若旧模板 ID 与当前项目无关资产冲突，解绑模板避免误关联
            entity.unset('template_id');
            entity.unset('template_ent_ids');
        } else {
            entity.set('template_id', mappedTemplateId);
        }
    }

    const templateEntIds = entity.get('template_ent_ids');
    if (templateEntIds) {
        const newTemplateEntIds: Record<string, any> = {};
        for (const oldId in templateEntIds) {
            if (entityMapping[oldId]) {
                newTemplateEntIds[entityMapping[oldId]] = templateEntIds[oldId];
            }
        }
        entity.set('template_ent_ids', newTemplateEntIds);
    }

    // children 置空，后续创建子实体时按序挂载
    entity.set('children', []);

    const assetMapper = (val: any) => mapAssetValue(val, assetMapping, sameProject, existingAssetIds);
    const entityMapper = (val: any) => mapEntityValue(val, entityMapping, sameProject);

    // 跨项目粘贴时重映射组件中的资产引用（不复制资产，目标项目无对应资产则保留 missing）
    if (!sameProject) {
        if (!ASSET_PATHS) {
            ASSET_PATHS = [];
            api.schema.components.list().forEach((component: string) => {
                const paths = api.schema.components.getFieldsOfType(component, 'asset');
                paths.forEach((path: string) => {
                    ASSET_PATHS.push(`components.${component}.${path}`);
                });
            });
        }

        for (let i = 0; i < ASSET_PATHS.length; i++) {
            remapField(entity, ASSET_PATHS[i], assetMapper);
        }
    }

    // 重映射脚本属性中的资产与实体引用
    if (entity.has('components.script.scripts')) {
        if (entity.has('components.script')) {
            // 仅当新旧项目脚本模式（Legacy vs Scripts 2.0）不一致时移除 script 组件
            if (api.hasLegacyScripts !== data.legacy_scripts) {
                entity.unset('components.script');
            } else {
                const scripts = entity.get('components.script.scripts');
                if (api.hasLegacyScripts && Array.isArray(scripts)) {
                    for (let i = 0; i < scripts.length; i++) {
                        const script = scripts[i];
                        if (!script?.attributes) {
                            continue;
                        }

                        for (const name in script.attributes) {
                            const attr = script.attributes[name];
                            if (!attr) {
                                continue;
                            }

                            if (attr.type === 'asset' && !sameProject) {
                                if (attr.value) {
                                    if (Array.isArray(attr.value)) {
                                        for (let j = 0; j < attr.value.length; j++) {
                                            entity.set(
                                                `components.script.scripts.${i}.attributes.${name}.value.${j}`,
                                                assetMapper(attr.value[j])
                                            );
                                        }
                                    } else {
                                        entity.set(
                                            `components.script.scripts.${i}.attributes.${name}.value`,
                                            assetMapper(attr.value)
                                        );
                                    }
                                }

                                if (attr.defaultValue) {
                                    if (Array.isArray(attr.defaultValue)) {
                                        for (let j = 0; j < attr.defaultValue.length; j++) {
                                            entity.set(
                                                `components.script.scripts.${i}.attributes.${name}.defaultValue.${j}`,
                                                assetMapper(attr.defaultValue[j])
                                            );
                                        }
                                    } else {
                                        entity.set(
                                            `components.script.scripts.${i}.attributes.${name}.defaultValue`,
                                            assetMapper(attr.defaultValue)
                                        );
                                    }
                                }
                            } else if (attr.type === 'entity') {
                                if (entityMapping[attr.value]) {
                                    entity.set(
                                        `components.script.scripts.${i}.attributes.${name}.value`,
                                        entityMapper(attr.value)
                                    );
                                }
                                if (entityMapping[attr.defaultValue]) {
                                    entity.set(
                                        `components.script.scripts.${i}.attributes.${name}.defaultValue`,
                                        entityMapper(attr.defaultValue)
                                    );
                                }
                            }
                        }
                    }
                } else if (scripts && typeof scripts === 'object') {
                    // Scripts 2.0
                    for (const script in scripts) {
                        const asset = api.assets.getAssetForScript(script);
                        if (!asset) {
                            continue;
                        }

                        const attrs = scripts[script]?.attributes;
                        if (!attrs || typeof attrs !== 'object') {
                            continue;
                        }

                        for (const key in attrs) {
                            const attrData = asset.get(`data.scripts.${script}.attributes.${key}`);
                            if (attrData) {
                                remapScriptAttribute(
                                    attrData,
                                    attrs[key],
                                    entity,
                                    `components.script.scripts.${script}.attributes.${key}`,
                                    entityMapping,
                                    assetMapping,
                                    sameProject,
                                    existingAssetIds
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    // 重映射组件中的实体引用
    const components = entity.get('components');
    if (components && typeof components === 'object') {
        Object.keys(components).forEach((componentName: string) => {
            const entityFields = api.schema.components.getFieldsOfType(componentName, 'entity');
            entityFields.forEach((fieldName: string) => {
                remapField(entity, `components.${componentName}.${fieldName}`, entityMapper);
            });
        });
    }
}

/** 按父先于子的拓扑顺序排列实体 ID，防止子实体先于父实体创建失败 */
function orderHierarchyTopologically(hierarchy: Record<string, any>): string[] {
    const keys = Object.keys(hierarchy);
    const visited = new Set<string>();
    const ordered: string[] = [];

    const visit = (id: string, stack = new Set<string>()) => {
        if (visited.has(id) || stack.has(id) || !hierarchy[id]) {
            return;
        }
        stack.add(id);
        const parentId = hierarchy[id].parent;
        if (parentId && hierarchy[parentId] && !visited.has(parentId)) {
            visit(parentId, stack);
        }
        stack.delete(id);
        visited.add(id);
        ordered.push(id);
    };

    for (let i = 0; i < keys.length; i++) {
        visit(keys[i]);
    }
    return ordered;
}

/**
 * Paste entities in backend (same project cross-branch or > USE_BACKEND_LIMIT entities)
 *
 * @param data - The clipboard data
 * @param parent - The parent entity
 * @param options - The paste options
 * @returns A promise that resolves to an array of pasted entities
 */
function pasteInBackend(data: Record<string, any>, parent: Entity, options: { history?: boolean }) {
    let entities: Entity[];
    let cancelWaitForEntities: () => void;

    let deferred: any = {
        resolve: null,
        reject: null
    };

    const promise = new Promise<Entity[]>((resolve, reject) => {
        deferred.resolve = resolve;
        deferred.reject = reject;
    });

    if (!evtMessenger) {
        evtMessenger = api.messenger.on('entity.copy', (data: any) => {
            const callback = api.jobs.finish(data.job_id);
            if (!callback) {
                return;
            }

            const result = data.multTaskResults.map((d: { newRootId: any }) => d.newRootId);
            callback(result);
        });
    }

    function redo() {
        parent = parent.latest();
        if (!parent) {
            return;
        }

        const jobId = api.jobs.start((newEntityIds: string[]) => {
            const cancel = api.entities.waitToExist(newEntityIds, TIME_WAIT_ENTITIES, (newEntities: Entity[]) => {
                entities = newEntities;

                api.selection.set(newEntities, { history: false });

                if (deferred) {
                    deferred.resolve(newEntities);
                    deferred = null;
                }
            });

            cancelWaitForEntities = () => {
                cancel();
                if (deferred) {
                    deferred.reject();
                    deferred = null;
                }
            };
        });

        const children = parent.get('children');
        const currentSceneId = api.realtime.scenes.current.uniqueId;
        const taskData: Record<string, any> = {
            projectId: api.projectId,
            branchId: data.branch || api.branchId,
            parentId: parent.get('resource_id'),
            sceneId: data.scene || currentSceneId,
            jobId: jobId,
            children: children,
            childIndex: children.length,
            entities: Object.keys(data.hierarchy)
                .filter((id: string) => {
                    return data.hierarchy[id].parent === null;
                })
                .map((id: string) => {
                    return {
                        id: id
                    };
                })
        };

        if ((data.scene && data.scene !== currentSceneId) || (data.branch && data.branch !== api.branchId)) {
            taskData.newSceneId = currentSceneId;
            taskData.newBranchId = api.branchId;
        }

        api.realtime.connection.sendMessage('pipeline', {
            name: 'entities-copy',
            data: taskData
        });
    }

    redo();

    if (options.history && api.history) {
        api.history.add({
            name: 'paste entities',
            redo: redo,
            combine: false,
            undo: () => {
                if (cancelWaitForEntities) {
                    cancelWaitForEntities();
                    cancelWaitForEntities = null;
                }

                if (entities && entities.length) {
                    api.entities.delete(entities, { history: false });
                }

                entities = null;
            }
        });
    }

    return promise;
}

/**
 * Paste entities copied into clipboard
 * under the specified parent.
 *
 * @param parent - The parent entity
 * @param options - Options
 * @param options.history - Whether to record a history action. Defaults to true.
 * @returns A promise that resolves to an array of new entities
 */
async function pasteEntities(parent: Entity, options: { history?: boolean } = {}) {
    if (options.history === undefined) {
        options.history = true;
    }

    // parse data from local storage
    const data = api.clipboard.value as any;
    if (!data || data.type !== 'entity' || !data.hierarchy) {
        return;
    }

    // paste on root if no parent specified
    if (!parent) {
        parent = api.entities.root;
    }

    const sameProject = String(data.project) === String(api.projectId);

    if (
        sameProject &&
        (data.branch !== api.branchId || Object.keys(data.hierarchy).length > USE_BACKEND_LIMIT)
    ) {
        const result = await pasteInBackend(data, parent, options);
        return result;
    }

    // 跨项目粘贴时构建一次 O(N) 目标资产索引，仅匹配已有资产，不复制任何资产
    const remappedAssets: Record<string, any> = {};
    let existingAssetIds = new Set<number>();
    if (!sameProject) {
        const targetIndex = buildTargetAssetIndex();
        existingAssetIds = targetIndex.existingIds;
        if (data.assets) {
            for (const key in data.assets) {
                remappedAssets[key] = remapAsset(key, data.assets, targetIndex);
            }
        }
    }

    // 为待粘贴实体生成全新的 resource_id
    const mapping: Record<string, any> = {};
    for (const guid in data.hierarchy) {
        mapping[guid] = Guid.create();
    }

    for (const guid in data.hierarchy) {
        if (data.hierarchy[guid].template_ent_ids) {
            for (const key in data.hierarchy[guid].template_ent_ids) {
                if (!mapping[key]) {
                    mapping[key] = Guid.create();
                }
            }
        }
    }

    // 按父先于子顺序创建实体
    const orderedIds = orderHierarchyTopologically(data.hierarchy);
    const selectedEntities: Entity[] = [];
    const newEntities: Record<string, Entity> = {};

    for (let i = 0; i < orderedIds.length; i++) {
        const resourceId = orderedIds[i];
        const observer = new Observer(data.hierarchy[resourceId]);

        // 仅选中顶层粘贴实体
        const select = !data.hierarchy[observer.get('parent')];

        remapEntitiesAndAssets(
            observer as unknown as Entity,
            parent,
            data,
            mapping,
            remappedAssets,
            sameProject,
            existingAssetIds
        );

        const json = observer.json() as any;
        newEntities[json.resource_id] = json;

        const entity = api.entities.create(json, {
            history: false,
            select: false
        });

        if (select && entity) {
            selectedEntities.push(entity);
        }
    }

    if (selectedEntities.length) {
        api.selection.set(selectedEntities, { history: false });
    }

    // add history
    if (options.history && api.history) {
        let deletedHierarchy: any[] = null;
        let previousSelection: any[] = null;

        api.history.add({
            name: 'paste entities',
            combine: false,
            undo: () => {
                parent = parent.latest();
                if (!parent) {
                    return;
                }

                deletedHierarchy = [];
                previousSelection = api.selection.items;

                for (const id in newEntities) {
                    const e = api.entities.get(id);
                    if (!e) {
                        continue;
                    }

                    const entityParent = e.parent;
                    if (!entityParent || !(entityParent.get('resource_id') in newEntities)) {
                        deletedHierarchy.push(e.jsonHierarchy());
                    }
                }

                if (deletedHierarchy.length) {
                    api.entities.delete(
                        deletedHierarchy.map((item: any) => api.entities.get(item.resource_id)),
                        {
                            history: false
                        }
                    );
                }
            },
            redo: () => {
                parent = parent.latest();
                if (!parent) {
                    return;
                }

                for (const entity of deletedHierarchy) {
                    api.entities.create(entity, { history: false, select: false });
                }

                deletedHierarchy = null;

                previousSelection = previousSelection.map((item: any) => item.latest()).filter((item: any) => !!item);

                api.selection.set(previousSelection, { history: false });

                previousSelection = null;
            }
        });
    }

    return selectedEntities;
}

export { pasteEntities };
