import type { Entity } from '../entity';
import { globals as api } from '../globals';
import { utils } from '../utils';

let ASSET_PATHS: string[] = null;

/**
 * 将资产 ID 对应的目录路径与名称存入剪贴板索引，供跨项目粘贴时按路径匹配
 *
 * @param assetIds - 单个或数组形式的资产 ID
 * @param assets - 剪贴板中的资产路径索引字典
 */
function storeAssetPaths(assetIds: unknown, assets: Record<number, any>) {
    const list = Array.isArray(assetIds) ? assetIds : [assetIds];

    for (let i = 0; i < list.length; i++) {
        const assetId = list[i];
        if (!assetId || assets[assetId as number]) {
            continue;
        }

        const asset = api.assets.get(assetId as number);
        if (!asset) {
            // 某个资产已丢失时跳过该项，继续处理数组中的其余资产引用
            continue;
        }

        const parts = [];

        const path = asset.get('path');
        if (path && path.length) {
            for (let j = 0; j < path.length; j++) {
                const pathId = path[j];
                const a = api.assets.get(pathId);
                if (!a) {
                    continue;
                }

                parts.push(a.get('name'));
            }
        }

        parts.push(asset.get('name'));

        assets[assetId as number] = {
            path: parts,
            type: asset.get('type')
        };
    }
}

/**
 * 递归收集脚本属性（含多层嵌套 json schema）引用的资产路径
 */
function collectScriptAttrAssets(attrDef: any, value: any, assets: Record<number, any>, depth = 0) {
    if (depth > 64 || value === null || value === undefined || !attrDef) {
        return;
    }

    if (attrDef.array) {
        if (!Array.isArray(value)) {
            return;
        }
        const elementDef = { ...attrDef, array: false };
        for (let i = 0; i < value.length; i++) {
            collectScriptAttrAssets(elementDef, value[i], assets, depth + 1);
        }
        return;
    }

    if (attrDef.type === 'asset') {
        storeAssetPaths(value, assets);
    } else if (attrDef.type === 'json' && Array.isArray(attrDef.schema) && typeof value === 'object') {
        for (let i = 0; i < attrDef.schema.length; i++) {
            const field = attrDef.schema[i];
            if (field && Object.prototype.hasOwnProperty.call(value, field.name)) {
                collectScriptAttrAssets(field, value[field.name], assets, depth + 1);
            }
        }
    }
}

/**
 * 收集实体及其子孙的层级数据与资产路径索引
 *
 * @param entity - 目标实体
 * @param data - 剪贴板数据容器
 */
function gatherDependencies(entity: Entity, data: Record<string, any>) {
    if (!entity) {
        return;
    }

    if (!ASSET_PATHS) {
        ASSET_PATHS = [];
        api.schema.components.list().forEach((component: string) => {
            const paths = api.schema.components.getFieldsOfType(component, 'asset');
            paths.forEach((path: string) => {
                ASSET_PATHS.push(`components.${component}.${path}`);
            });
        });
    }

    // 保存实体快照 JSON
    const resourceId = entity.get('resource_id');
    if (!data.hierarchy[resourceId]) {
        data.hierarchy[resourceId] = entity.json();
    }

    // 记录模板实例关联的模板资产路径
    const templateId = entity.get('template_id');
    if (templateId) {
        storeAssetPaths(templateId, data.assets);
    }

    // 收集所有组件声明的资产引用
    for (let i = 0; i < ASSET_PATHS.length; i++) {
        const path = ASSET_PATHS[i];
        utils.expandPath(entity, path, (entity, path) => {
            const assets = entity.get(path);
            if (assets) storeAssetPaths(assets, data.assets);
        });
    }

    // 收集脚本属性中的资产引用
    if (entity.has('components.script.scripts')) {
        const scripts = entity.get('components.script.scripts');

        if (scripts) {
            if (api.hasLegacyScripts) {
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

                        if (attr.type === 'asset') {
                            if (attr.value) {
                                storeAssetPaths(attr.value, data.assets);
                            }

                            if (attr.defaultValue) {
                                storeAssetPaths(attr.defaultValue, data.assets);
                            }
                        }
                    }
                }
            } else {
                for (const key in scripts) {
                    const scriptData = scripts[key];
                    if (!scriptData || !scriptData.attributes) {
                        continue;
                    }

                    const asset = api.assets.getAssetForScript(key);
                    if (!asset) {
                        continue;
                    }

                    const assetData = asset.get(`data.scripts.${key}.attributes`);
                    if (!assetData) {
                        continue;
                    }

                    for (const name in assetData) {
                        const componentAttribute = scriptData.attributes[name];
                        if (componentAttribute === null || componentAttribute === undefined) {
                            continue;
                        }

                        collectScriptAttrAssets(assetData[name], componentAttribute, data.assets);
                    }
                }
            }
        }
    }

    const children = entity.get('children');
    if (Array.isArray(children)) {
        for (let i = 0; i < children.length; i++) {
            const child = api.entities.get(children[i]);
            if (child) {
                gatherDependencies(child, data);
            }
        }
    }
}

/** 按父节点 children 中的下标排序，预先缓存索引避免 O(C^2) 查找 */
function sortEntities(entities: Entity[]) {
    if (entities.length <= 1) {
        return;
    }

    const indexByParent = new Map<string, Map<string, number>>();
    const getIndex = (entity: Entity): number => {
        const parentId = entity.get('parent');
        if (!parentId) {
            return -1;
        }
        let childMap = indexByParent.get(parentId);
        if (!childMap) {
            childMap = new Map<string, number>();
            const parent = api.entities.get(parentId);
            const children = parent?.get('children');
            if (Array.isArray(children)) {
                for (let i = 0; i < children.length; i++) {
                    childMap.set(children[i], i);
                }
            }
            indexByParent.set(parentId, childMap);
        }
        return childMap.get(entity.get('resource_id')) ?? -1;
    };

    entities.sort((a: Entity, b: Entity) => getIndex(a) - getIndex(b));
}

/**
 * Copy specified entities to localStorage clipboard. Can be used
 * to paste these entities later on.
 *
 * @param entities - The entities
 */
function copyEntities(entities: Entity[]) {
    const currentScene = api.realtime?.scenes?.current;
    if (!currentScene) {
        throw new Error('No current scene loaded');
    }

    // build index
    const selection: Record<string, Entity> = Object.fromEntries(
        entities.map((entity: Entity) => [entity.get('resource_id'), entity])
    );
    const resourceIds = Object.keys(selection);

    const data: Record<string, any> = {
        project: api.projectId,
        scene: currentScene.uniqueId,
        branch: api.branchId,
        legacy_scripts: api.hasLegacyScripts,
        hierarchy: {},
        assets: {},
        type: 'entity',
        value: resourceIds.length === 1 ? resourceIds[0] : resourceIds
    };

    sortEntities(entities);

    for (let i = 0; i < entities.length; i++) {
        const e = entities[i];
        let p = e.parent;
        let isParentSelected = false;
        while (p) {
            if (selection[p.get('resource_id')]) {
                isParentSelected = true;
                break;
            }

            p = p.parent;
        }

        // 若祖先节点已被选中则跳过子节点，避免重复收集
        if (isParentSelected) {
            delete selection[e.get('resource_id')];
            continue;
        }

        gatherDependencies(e, data);
    }

    for (const key in selection) {
        // 顶层复制实体的 parent 置为 null，粘贴时挂到目标父节点下
        if (data.hierarchy[key]) {
            data.hierarchy[key].parent = null;
        }
    }

    // save to local storage
    api.clipboard.value = data;
}

export { copyEntities };
