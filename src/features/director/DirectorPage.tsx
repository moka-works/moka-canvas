import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Euler, Vector3 } from "three";
import {
  activeShotOf,
  actorFormFor,
  createDirectorScene,
  directorControlMode,
  directorSceneOf,
  freePosition,
  objectFootprint,
  type DirectorActorArchetype,
  type DirectorLight,
  type DirectorNodeData,
  type DirectorQuat,
  type DirectorScene,
  type DirectorSolidShape,
  type DirectorTransform,
} from "../../shared/domain";
import { assetUrl, assetsApi, isApiError } from "../../api";
import type { AssetChange } from "../../api";
import { i18n } from "../../shared/i18n";
import { currentUiPrefs, rememberUiPrefs } from "../../shared/prefs/prefsData";
import { execute } from "../editor/commands/execute";
import { useAppStore } from "../editor/stores/appStore";
import { useProjectStore } from "../editor/stores/projectStore";
import {
  canRecordCanvas,
  canRender3d,
  lowTextureBudget,
  probeDirectorCapabilities,
} from "./capabilities";
import {
  DirectorDeliverDialog,
  type DirectorDeliveryError,
  type DirectorDeliveryOptions,
} from "./components/DirectorDeliverDialog";
import { DirectorOnboarding } from "./components/DirectorOnboarding";
import { BlockingLane } from "./panels/BlockingLane";
import { DirectorTopBar } from "./panels/DirectorTopBar";
import { ShotCard } from "./panels/ShotCard";
import { StageBoard } from "./panels/StageBoard";
import { ViewportDock } from "./panels/ViewportDock";
import {
  CAMERA_PRESETS,
  addCamera,
  addEnsemble,
  duplicateShot,
  addLight,
  addModelObject,
  addPerformer,
  addPlateObject,
  addShot,
  addSolid,
  cameraFromPreset,
  changeArchetype,
  duplicateObject,
  removeCamera,
  removeLight,
  removeObject,
  removeShot,
  setActiveShot,
  updateCamera,
  updateLight,
  updateObject,
  updateScene,
  updateShot,
  type DirectorProp,
} from "./staging";
import {
  StageViewport,
  type DirectorCaptureContext,
} from "./stage/StageViewport";
import { captureFrame, recordBlocking } from "./stage/capture";
import { compileDirection } from "./stage/direction";
import type { ModelAnimation } from "./stage/ModelView";
import {
  applyBoneRotation,
  applyCameraTransform,
  applyObjectTransform,
  cameraMoveKeyframes,
  mergeKeyframes,
  pathKeyframes,
  recordKeyframe,
  sampleTransform,
  snapTime,
  upsertTransformKeyframe,
  type PathPoint,
} from "./stage/animation";
import { autoBoneMap, rigReady } from "./stage/rig";
import { closeDirector, useDirectorStore } from "./stores/directorStore";
import type {
  DirectorPlate,
  DirectorSelection,
  DirectorViewportApi,
} from "./types";

const PANEL_MIN = 248;
const PANEL_MAX = 420;

function saveToneOf(
  status: string,
): "saved" | "saving" | "failed" | "conflict" {
  if (status === "saving") return "saving";
  if (status === "conflicted") return "conflict";
  if (status === "error") return "failed";
  return "saved";
}

/** A scene or shot name as a file name part, without the separators. */
function fileNamePart(value: string): string {
  return value.replace(/[\\/:*?"<>|]+/g, "-").trim() || "shot";
}

/**
 * The director desk: a page of its own where a scene is staged.
 *
 * The room reads the scene from the document and writes every committed
 * change back as a whole-scene replacement. The draft in the room's store is
 * the authority while the page is open; the document is what survives it.
 */
export function DirectorPage() {
  const { t } = useTranslation(["director", "editor"]);
  const nodeId = useDirectorStore((state) => state.nodeId);
  const draft = useDirectorStore((state) => state.draft);
  const mode = useDirectorStore((state) => state.mode);
  const view = useDirectorStore((state) => state.view);
  const renderMode = useDirectorStore((state) => state.renderMode);
  const transformMode = useDirectorStore((state) => state.transformMode);
  const selection = useDirectorStore((state) => state.selection);
  const playhead = useDirectorStore((state) => state.playhead);
  const playing = useDirectorStore((state) => state.playing);
  const autoKey = useDirectorStore((state) => state.autoKey);
  const saveError = useDirectorStore((state) => state.saveError);
  const [pathMode, setPathMode] = useState<"object" | "camera" | null>(null);
  const safeFrames = useDirectorStore((state) => state.safeFrames);
  const thirds = useDirectorStore((state) => state.thirds);
  const centerCross = useDirectorStore((state) => state.centerCross);
  const past = useDirectorStore((state) => state.past);
  const future = useDirectorStore((state) => state.future);
  const moka = useProjectStore((state) => state.moka);
  const saveStatus = useProjectStore((state) => state.saveStatus);
  const projectSaveError = useProjectStore((state) => state.saveError);
  const [capabilities] = useState(probeDirectorCapabilities);
  const [leftWidth, setLeftWidth] = useState(300);
  const [rightWidth, setRightWidth] = useState(330);
  const [leftOpen, setLeftOpen] = useState(
    () => !window.matchMedia("(max-width: 960px)").matches,
  );
  const [rightOpen, setRightOpen] = useState(
    () => !window.matchMedia("(max-width: 1180px)").matches,
  );
  const [motionOpen, setMotionOpen] = useState(true);
  const [onboarding, setOnboarding] = useState(0);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [exit, setExit] = useState<"conflict" | "error" | null>(null);
  const [uploading, setUploading] = useState(false);
  const [deliverOpen, setDeliverOpen] = useState(false);
  const [delivering, setDelivering] = useState(false);
  const [deliveryError, setDeliveryError] =
    useState<DirectorDeliveryError | null>(null);
  const [captureReady, setCaptureReady] = useState(false);
  const capture = useRef<DirectorCaptureContext | null>(null);
  const viewportApi = useRef<DirectorViewportApi | null>(null);
  const deliveryAbort = useRef<AbortController | null>(null);
  const reportCapture = useCallback(
    (context: DirectorCaptureContext | null) => {
      capture.current = context;
      setCaptureReady(context !== null);
    },
    [],
  );

  const canvas = moka?.canvas.find((item) =>
    item.nodes.some((node) => node.id === nodeId),
  );
  const node = canvas?.nodes.find((item) => item.id === nodeId);
  const documentScene = moka && node ? directorSceneOf(moka, node) : undefined;
  const scene =
    draft && documentScene && draft.id === documentScene.id
      ? draft
      : documentScene;
  const selectionAvailable =
    selection &&
    scene &&
    (selection.kind === "object"
      ? scene.objects.some((object) => object.id === selection.id)
      : selection.kind === "camera"
        ? scene.cameras.some((camera) => camera.id === selection.id)
        : scene.lights.some((light) => light.id === selection.id));

  // The room opens onto the card's scene and follows the document when it is
  // replaced elsewhere; its own writes carry the same timestamp and are left
  // alone.
  useEffect(() => {
    if (!node || !documentScene) return;
    const room = useDirectorStore.getState();
    if (room.nodeId !== node.id || room.draft?.id !== documentScene.id) {
      room.open(node.id, documentScene);
    } else {
      room.sync(documentScene);
    }
  }, [node, documentScene]);

  useEffect(() => {
    if (!selectionAvailable && selection) {
      useDirectorStore.getState().setSelection(null);
    }
  }, [selectionAvailable, selection]);

  useEffect(() => {
    if (currentUiPrefs().directorOnboarding === null) {
      setOnboardingOpen(true);
    }
  }, []);

  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => {
      if (useProjectStore.getState().pending.length === 0) return;
      // A draft the desk has not written yet is worth a browser's own question;
      // a clean document closes without one.
      event.preventDefault();
      event.returnValue = "";
    };
    const flushAway = () => {
      void useProjectStore.getState().flush();
    };
    window.addEventListener("beforeunload", protect);
    window.addEventListener("pagehide", flushAway);
    return () => {
      window.removeEventListener("beforeunload", protect);
      window.removeEventListener("pagehide", flushAway);
    };
  }, []);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 960px)");
    const follow = () => {
      if (!query.matches) return;
      setLeftOpen(false);
      setRightOpen(false);
    };
    follow();
    query.addEventListener("change", follow);
    return () => query.removeEventListener("change", follow);
  }, []);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 700px)");
    const follow = () => {
      if (!query.matches) return;
      setLeftOpen(false);
      setRightOpen(false);
    };
    query.addEventListener("change", follow);
    return () => query.removeEventListener("change", follow);
  }, []);

  const edit = useCallback(
    (recipe: (scene: DirectorScene) => DirectorScene) =>
      useDirectorStore.getState().edit(recipe),
    [],
  );

  const anchor = useCallback((): [number, number] => {
    const current = useDirectorStore.getState().selection;
    const active = current ? useDirectorStore.getState().draft : null;
    const object =
      active && current?.kind === "object"
        ? active.objects.find((entry) => entry.id === current.id)
        : undefined;
    if (object) {
      return [object.transform.position[0], object.transform.position[2]];
    }
    return [0, 0];
  }, []);

  const notify = (message: string, detail?: string) =>
    useAppStore.getState().pushToast("error", message, undefined, detail);

  const addPerformerOf = (archetype: DirectorActorArchetype) => {
    let created: string | null = null;
    edit((current) => {
      const result = addPerformer(current, archetype, anchor());
      created = result.id;
      return result.scene;
    });
    if (created) {
      useDirectorStore.getState().setSelection({ kind: "object", id: created });
    }
  };

  const addEnsembleOf = () => {
    let first: string | null = null;
    edit((current) => {
      const result = addEnsemble(current, anchor());
      first = result.ids[0] ?? null;
      return result.scene;
    });
    if (first) {
      useDirectorStore.getState().setSelection({ kind: "object", id: first });
    }
  };

  const addPropOf = (prop: DirectorProp) => {
    let created: string | null = null;
    edit((current) => {
      const result = addSolid(
        current,
        prop.shape,
        prop.size,
        i18n.t(`director:props.${prop.id}`),
        anchor(),
        prop.color,
      );
      created = result.id;
      return result.scene;
    });
    if (created) {
      useDirectorStore.getState().setSelection({ kind: "object", id: created });
    }
  };

  const addSolidOf = (shape: DirectorSolidShape) => {
    const size: [number, number, number] =
      shape === "sphere"
        ? [0.5, 0.5, 0.5]
        : shape === "cylinder"
          ? [0.5, 1, 0.5]
          : shape === "plane"
            ? [2, 2, 1]
            : [1, 1, 1];
    let created: string | null = null;
    edit((current) => {
      const result = addSolid(
        current,
        shape,
        size,
        i18n.t(`director:shapes.${shape}`),
        anchor(),
      );
      created = result.id;
      return result.scene;
    });
    if (created) {
      useDirectorStore.getState().setSelection({ kind: "object", id: created });
    }
  };

  const addModelOf = (assetId: string, name: string) => {
    let created: string | null = null;
    edit((current) => {
      const result = addModelObject(current, assetId, name, anchor());
      created = result.id;
      return result.scene;
    });
    if (created) {
      useDirectorStore.getState().setSelection({ kind: "object", id: created });
    }
  };

  const addCameraOf = (presetIndex: number) => {
    let created: string | null = null;
    edit((current) => {
      const result =
        presetIndex >= 0
          ? cameraFromPreset(current, CAMERA_PRESETS[presetIndex])
          : addCamera(current);
      created = result.id;
      return result.scene;
    });
    if (created) {
      useDirectorStore.getState().setSelection({ kind: "camera", id: created });
      useDirectorStore.getState().setView("camera");
    }
  };

  const addLightOf = (type: DirectorLight["type"]) => {
    let created: string | null = null;
    edit((current) => {
      const result = addLight(current, type);
      created = result.id;
      return result.scene;
    });
    if (created) {
      useDirectorStore.getState().setSelection({ kind: "light", id: created });
    }
  };

  const removeSelected = (target: DirectorSelection | null = selection) => {
    if (!target) return;
    if (target.kind === "camera" && (scene?.cameras.length ?? 0) <= 1) {
      notify(t("director:cameras.lastOne"));
      return;
    }
    edit((current) =>
      target.kind === "object"
        ? removeObject(current, target.id)
        : target.kind === "light"
          ? removeLight(current, target.id)
          : removeCamera(current, target.id),
    );
    useDirectorStore.getState().setSelection(null);
  };

  const duplicateSelected = (target: DirectorSelection | null = selection) => {
    if (!target) return;
    if (target.kind === "object") {
      let created: string | null = null;
      edit((current) => {
        const result = duplicateObject(current, target.id);
        if (!result) return current;
        created = result.id;
        return result.scene;
      });
      if (created) {
        useDirectorStore
          .getState()
          .setSelection({ kind: "object", id: created });
      }
      return;
    }
    if (target.kind === "camera") {
      const source = scene?.cameras.find((camera) => camera.id === target.id);
      if (!source) return;
      const settings = structuredClone(source);
      delete (settings as { id?: string }).id;
      let created: string | null = null;
      edit((current) => {
        const result = addCamera(current, {
          ...settings,
          name: i18n.t("director:staging.copyOf", { name: source.name }),
        });
        created = result.id;
        return result.scene;
      });
      if (created) {
        useDirectorStore
          .getState()
          .setSelection({ kind: "camera", id: created });
      }
      return;
    }
    const source = scene?.lights.find((light) => light.id === target.id);
    if (!source) return;
    let created: string | null = null;
    edit((current) => {
      const result = addLight(current, source.type);
      created = result.id;
      return updateLight(result.scene, result.id, {
        ...structuredClone(source),
        id: result.id,
        name: i18n.t("director:staging.copyOf", { name: source.name }),
      });
    });
    if (created) {
      useDirectorStore.getState().setSelection({ kind: "light", id: created });
    }
  };

  const toggleVisible = (objectId: string) => {
    edit((current) => {
      const object = current.objects.find((entry) => entry.id === objectId);
      return object
        ? updateObject(current, objectId, { visible: !object.visible })
        : current;
    });
  };

  const changeArchetypeOf = (id: string, archetype: DirectorActorArchetype) => {
    const object = scene?.objects.find((entry) => entry.id === id);
    if (!object) return;
    if (object.archetype) {
      const before = actorFormFor(object.archetype);
      const after = actorFormFor(archetype);
      if (
        before !== after &&
        !window.confirm(t("director:actors.crossFormConfirm"))
      ) {
        return;
      }
    }
    edit((current) => changeArchetype(current, id, archetype));
  };

  const onTransformPreview = (
    target: DirectorSelection,
    transform: DirectorTransform,
  ) => {
    const room = useDirectorStore.getState();
    const base = room.gesture ?? room.draft;
    if (!base) return;
    const fps = activeShotOf(base)?.fps ?? 30;
    if (target.kind === "object") {
      room.update(() =>
        applyObjectTransform(
          base,
          target.id,
          transform,
          room.autoKey,
          room.playhead,
          fps,
        ),
      );
      return;
    }
    if (target.kind === "light") {
      room.update(() => updateLight(base, target.id, { transform }));
      return;
    }
    const baseCamera = base.cameras.find((camera) => camera.id === target.id);
    if (!baseCamera) return;
    const rendered =
      sampleTransform(baseCamera.keyframes, room.playhead) ??
      baseCamera.transform;
    let nextTarget = baseCamera.target;
    if (transformMode === "translate") {
      nextTarget = [
        baseCamera.target[0] + (transform.position[0] - rendered.position[0]),
        baseCamera.target[1] + (transform.position[1] - rendered.position[1]),
        baseCamera.target[2] + (transform.position[2] - rendered.position[2]),
      ];
    } else if (transformMode === "rotate") {
      const distance = Math.max(
        1e-4,
        new Vector3(...baseCamera.target)
          .sub(new Vector3(...rendered.position))
          .length(),
      );
      const direction = new Vector3(0, 0, -1).applyEuler(
        new Euler(...transform.rotation),
      );
      nextTarget = [
        transform.position[0] + direction.x * distance,
        transform.position[1] + direction.y * distance,
        transform.position[2] + direction.z * distance,
      ];
    }
    const next = applyCameraTransform(
      base,
      target.id,
      { ...transform, scale: [1, 1, 1] },
      room.autoKey,
      room.playhead,
      fps,
    );
    room.update(() => ({
      ...next,
      cameras: next.cameras.map((camera) =>
        camera.id === target.id ? { ...camera, target: nextTarget } : camera,
      ),
    }));
  };

  const onBonePreview = (target: DirectorSelection, rotation: DirectorQuat) => {
    if (!target.bone) return;
    const room = useDirectorStore.getState();
    const base = room.gesture ?? room.draft;
    if (!base) return;
    const fps = activeShotOf(base)?.fps ?? 30;
    room.update(() =>
      applyBoneRotation(
        base,
        target.id,
        target.bone!,
        rotation,
        room.autoKey,
        room.playhead,
        fps,
      ),
    );
  };

  const handleModelLoaded = useCallback(
    (objectId: string, animations: ModelAnimation[], boneNames: string[]) => {
      const current = useDirectorStore.getState().draft;
      const object = current?.objects.find((entry) => entry.id === objectId);
      if (!object) return;
      const names = animations.map((animation) => animation.name);
      const heldNames = object.rig?.animationNames ?? [];
      const sameRig =
        [...heldNames].sort().join("\u0000") ===
        [...names].sort().join("\u0000");
      const hasClips = (object.motionClips?.length ?? 0) > 0;
      const boneMap = object.kind === "performer" ? autoBoneMap(boneNames) : {};
      // A model turned into a performer needs its joints read again even when
      // its animation list has not changed: the first loading saw a model and
      // deliberately mapped nothing.
      const needsMapping =
        object.kind === "performer" &&
        rigReady(boneMap) &&
        object.rig?.status !== "ready";
      if (sameRig && (hasClips || animations.length === 0) && !needsMapping) {
        return;
      }
      const rig = {
        status: (object.kind === "performer" && rigReady(boneMap)
          ? "ready"
          : "unmapped") as "ready" | "unmapped",
        boneMap,
        animationNames: names,
      };
      const clips =
        sameRig && object.motionClips?.length
          ? object.motionClips
          : animations.map((animation) => ({
              id: crypto.randomUUID(),
              name: animation.name,
              sourceAnimation: animation.name,
              start: 0,
              duration: animation.duration,
              playbackRate: 1,
              loop: true,
            }));
      const active = clips.some((clip) => clip.id === object.activeMotionClipId)
        ? object.activeMotionClipId
        : clips[0]?.id;
      edit((scene) =>
        updateObject(scene, objectId, {
          rig,
          motionClips: clips,
          ...(active !== undefined ? { activeMotionClipId: active } : {}),
        }),
      );
    },
    [edit],
  );

  const useAsPerformer = (id: string) => {
    edit((current) => {
      const object = current.objects.find((entry) => entry.id === id);
      if (!object) return current;
      return updateObject(current, id, {
        kind: "performer",
        archetype: object.archetype ?? "standard",
        pose: object.pose ?? "neutral",
      });
    });
  };

  const placeOnGround = (x: number, z: number) => {
    const room = useDirectorStore.getState();
    const target = room.selection;
    if (target?.kind !== "object") return;
    edit((current) => {
      const object = current.objects.find((entry) => entry.id === target.id);
      if (!object) return current;
      const others = current.objects.filter((entry) => entry.id !== target.id);
      const [placedX, placedZ] = freePosition(others, objectFootprint(object), {
        x,
        z,
      });
      const from =
        sampleTransform(object.keyframes, room.playhead) ?? object.transform;
      const fps = activeShotOf(current)?.fps ?? 30;
      return applyObjectTransform(
        current,
        target.id,
        {
          ...from,
          position: [placedX, from.position[1], placedZ],
        },
        room.autoKey,
        room.playhead,
        fps,
      );
    });
  };

  const recordNow = () => {
    const room = useDirectorStore.getState();
    const current = room.draft;
    if (!current) return;
    const shot = activeShotOf(current);
    const target =
      room.selection ??
      (shot
        ? ({ kind: "camera", id: shot.cameraId } as DirectorSelection)
        : null);
    edit((scene) =>
      recordKeyframe(scene, target, room.playhead, shot?.fps ?? 30),
    );
  };

  const applyCameraMove = () => {
    const current = useDirectorStore.getState().draft;
    const shot = current ? activeShotOf(current) : undefined;
    if (!shot) return;
    edit((scene) => {
      const camera = scene.cameras.find((entry) => entry.id === shot.cameraId);
      if (!camera) return scene;
      return updateCamera(scene, camera.id, {
        keyframes: cameraMoveKeyframes(camera, shot.cameraMove, shot.duration),
      });
    });
    useDirectorStore.getState().setMode("motion");
  };

  const completePath = (points: PathPoint[]) => {
    const room = useDirectorStore.getState();
    const mode = pathMode;
    const target = room.selection;
    const current = room.draft;
    if (!mode || !target || !current || points.length === 0) {
      setPathMode(null);
      return;
    }
    const shot = activeShotOf(current);
    const duration = shot?.duration ?? 6;
    const start = Math.min(room.playhead, Math.max(0, duration - 0.5));
    edit((scene) => {
      if (mode === "object" && target.kind === "object") {
        const object = scene.objects.find((entry) => entry.id === target.id);
        if (!object) return scene;
        const from =
          sampleTransform(object.keyframes, start) ?? object.transform;
        const frames = pathKeyframes(
          points,
          start,
          duration - start,
          from,
          true,
          0,
        );
        return updateObject(scene, object.id, {
          keyframes: mergeKeyframes(object.keyframes, frames),
        });
      }
      if (mode === "camera" && target.kind === "camera") {
        const camera = scene.cameras.find((entry) => entry.id === target.id);
        if (!camera) return scene;
        const from =
          sampleTransform(camera.keyframes, start) ?? camera.transform;
        const frames = pathKeyframes(
          points,
          start,
          duration - start,
          from,
          true,
          Math.PI,
        );
        return updateCamera(scene, camera.id, {
          keyframes: mergeKeyframes(camera.keyframes, frames),
        });
      }
      return scene;
    });
    setPathMode(null);
    useDirectorStore.getState().setMode("motion");
  };

  const changeKeyframeEasing = (
    ref: import("./types").DirectorKeyframeRef,
    easing: "step" | "linear" | "smooth",
  ) => {
    edit((scene) => {
      if (ref.kind === "camera") {
        const camera = scene.cameras.find((entry) => entry.id === ref.id);
        if (!camera) return scene;
        return updateCamera(scene, ref.id, {
          keyframes: camera.keyframes.map((frame) =>
            frame.id === ref.keyframeId ? { ...frame, easing } : frame,
          ),
        });
      }
      const object = scene.objects.find((entry) => entry.id === ref.id);
      if (!object) return scene;
      if (ref.bone) {
        return updateObject(scene, ref.id, {
          boneTracks: object.boneTracks?.map((track) =>
            track.bone === ref.bone
              ? {
                  ...track,
                  keyframes: track.keyframes.map((frame) =>
                    frame.id === ref.keyframeId ? { ...frame, easing } : frame,
                  ),
                }
              : track,
          ),
        });
      }
      return updateObject(scene, ref.id, {
        keyframes: object.keyframes.map((frame) =>
          frame.id === ref.keyframeId ? { ...frame, easing } : frame,
        ),
      });
    });
  };

  const deleteKeyframe = (ref: import("./types").DirectorKeyframeRef) => {
    edit((scene) => {
      if (ref.kind === "camera") {
        const camera = scene.cameras.find((entry) => entry.id === ref.id);
        if (!camera) return scene;
        return updateCamera(scene, ref.id, {
          keyframes: camera.keyframes.filter(
            (frame) => frame.id !== ref.keyframeId,
          ),
        });
      }
      const object = scene.objects.find((entry) => entry.id === ref.id);
      if (!object) return scene;
      if (ref.bone) {
        const tracks = (object.boneTracks ?? [])
          .map((track) =>
            track.bone === ref.bone
              ? {
                  ...track,
                  keyframes: track.keyframes.filter(
                    (frame) => frame.id !== ref.keyframeId,
                  ),
                }
              : track,
          )
          .filter((track) => track.keyframes.length > 0);
        return updateObject(scene, ref.id, { boneTracks: tracks });
      }
      return updateObject(scene, ref.id, {
        keyframes: object.keyframes.filter(
          (frame) => frame.id !== ref.keyframeId,
        ),
      });
    });
  };

  const uploadModel = async (file: File) => {
    const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (extension !== "glb" && extension !== "gltf") {
      notify(
        t("director:models.unsupported", { ext: extension || file.name }),
        t("director:models.exportGlb"),
      );
      return;
    }
    setUploading(true);
    try {
      await useProjectStore.getState().flush();
      const saved = await assetsApi.upload(file, { categoryHint: "models" });
      useProjectStore.getState().integrateAssetEntry(saved.entry, {
        revision: saved.revision,
        updatedAt: saved.updatedAt,
      });
      addModelOf(saved.entry.id, saved.entry.name);
      useAppStore
        .getState()
        .pushToast(
          "success",
          t("director:models.uploaded", { name: saved.entry.name }),
        );
    } catch (error) {
      notify(
        error instanceof Error ? error.message : String(error),
        t("director:models.uploadFailed"),
      );
    } finally {
      setUploading(false);
    }
  };

  const plates: DirectorPlate[] = useMemo(() => {
    if (!canvas || !node) return [];
    return canvas.edges
      .filter(
        (edge) =>
          edge.target.nodeId === node.id && edge.target.portId === "plates",
      )
      .map((edge) => {
        const source = canvas.nodes.find(
          (candidate) => candidate.id === edge.source.nodeId,
        );
        const assetId = (source?.data as { assetId?: string })?.assetId;
        return {
          nodeId: edge.source.nodeId,
          title: source?.title ?? edge.source.nodeId,
          assetId,
        };
      });
  }, [canvas, node]);

  const leave = async () => {
    if (delivering) {
      notify(t("director:deliver.working"));
      return;
    }
    const project = useProjectStore.getState();
    if (project.saveStatus === "conflicted") {
      setExit("conflict");
      return;
    }
    await project.flush();
    const after = useProjectStore.getState().saveStatus;
    if (after === "conflicted" || after === "error") {
      setExit(after === "conflicted" ? "conflict" : "error");
      return;
    }
    closeDirector();
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        target.closest(
          "input, textarea, select, [contenteditable='true'], [role='textbox']",
        )
      ) {
        return;
      }
      const room = useDirectorStore.getState();
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) room.redo();
        else room.undo();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "y") {
        event.preventDefault();
        room.redo();
        return;
      }
      if (event.key === "Escape") {
        if (pathMode) {
          setPathMode(null);
          return;
        }
        if (room.gesture) room.cancelGesture();
        else room.setSelection(null);
        return;
      }
      if (event.key === "w" || event.key === "W")
        room.setTransformMode("translate");
      if (event.key === "e" || event.key === "E")
        room.setTransformMode("rotate");
      if (event.key === "r" || event.key === "R")
        room.setTransformMode("scale");
      if (
        (event.key === "Delete" || event.key === "Backspace") &&
        room.selection
      ) {
        event.preventDefault();
        removeSelected(room.selection);
      }
      if (
        (event.key === "h" || event.key === "H") &&
        room.selection?.kind === "object"
      ) {
        toggleVisible(room.selection.id);
      }
      if (event.key === " ") {
        event.preventDefault();
        room.setPlaying(!room.playing);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const room = useDirectorStore.getState();
      const current = room.draft;
      if (!current) {
        room.setPlaying(false);
        return;
      }
      const shot = activeShotOf(current);
      const duration = shot?.duration ?? 6;
      const elapsed = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      let time = room.playhead + elapsed;
      if (time >= duration) time = duration > 0 ? time % duration : 0;
      room.setPlayhead(time);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  useEffect(() => {
    const shot = scene ? activeShotOf(scene) : undefined;
    if (shot && playhead > shot.duration) {
      useDirectorStore.getState().setPlayhead(0);
    }
  }, [scene, playhead]);

  const beginResize = (side: "left" | "right", event: ReactPointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = side === "left" ? leftWidth : rightWidth;
    const move = (pointer: PointerEvent) => {
      const delta =
        side === "left" ? pointer.clientX - startX : startX - pointer.clientX;
      const width = Math.max(
        PANEL_MIN,
        Math.min(PANEL_MAX, startWidth + delta),
      );
      if (side === "left") setLeftWidth(width);
      else setRightWidth(width);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const recover = () => {
    if (!node || !canvas) return;
    const fresh = createDirectorScene(node.title);
    const data = node.data as DirectorNodeData;
    execute(i18n.t("editor:history.createDirector"), [
      { type: "addDirectorScene", scene: fresh },
      {
        type: "updateNode",
        canvasId: canvas.id,
        nodeId: node.id,
        patch: { data: { director: { ...data.director, sceneId: fresh.id } } },
      },
    ]);
  };

  const saveTone = saveToneOf(saveStatus);
  const saveLabel = t(`director:save.${saveTone}`);
  const rawSaveError = projectSaveError ?? saveError ?? null;

  if (!node || !canvas) {
    return (
      <main
        aria-label={t("director:page.title")}
        className="director-page"
        data-testid="director-page"
      >
        <header className="director-topbar">
          <button className="button" onClick={closeDirector} type="button">
            {t("director:page.back")}
          </button>
          <h1>{t("director:page.title")}</h1>
        </header>
        <section className="director-capability" role="alert">
          <h2>{t("director:page.nodeMissing.title")}</h2>
          <p>{t("director:page.nodeMissing.body")}</p>
        </section>
      </main>
    );
  }

  if (!scene) {
    return (
      <main
        aria-label={t("director:page.title")}
        className="director-page"
        data-testid="director-page"
      >
        <header className="director-topbar">
          <button className="button" onClick={closeDirector} type="button">
            {t("director:page.back")}
          </button>
          <h1>{node.title}</h1>
        </header>
        <section className="director-capability" role="alert">
          <h2>{t("director:page.sceneMissing.title")}</h2>
          <p>{t("director:page.sceneMissing.body", { title: node.title })}</p>
          <button className="button" onClick={recover} type="button">
            {t("director:page.sceneMissing.recover")}
          </button>
        </section>
      </main>
    );
  }

  const models = moka?.resources.models ?? [];
  const images = moka?.resources.images ?? [];
  const shot = activeShotOf(scene);
  const assetNames = new Map<string, string>();
  for (const entry of Object.values(moka?.resources ?? {}).flat()) {
    assetNames.set(entry.id, entry.name);
  }
  const promptLocale = (i18n.language || "en").startsWith("zh")
    ? ("zh" as const)
    : ("en" as const);
  const compiledPrompt = shot
    ? compileDirection(scene, shot, promptLocale, (id) => assetNames.get(id))
    : "";

  const duplicateShotNow = (id: string) => {
    let created: string | null = null;
    edit((current) => {
      const result = duplicateShot(current, id);
      if (!result) return current;
      created = result.id;
      return result.scene;
    });
    if (created) {
      useDirectorStore.getState().setPlayhead(0);
    }
  };

  const deleteShotNow = (id: string) => {
    edit((current) => removeShot(current, id));
    useDirectorStore.getState().setPlayhead(0);
  };

  const alignCameraToView = () => {
    const view = viewportApi.current?.currentView();
    const current = useDirectorStore.getState().draft;
    if (!view || !current) return;
    const used = activeShotOf(current);
    const camera = used
      ? current.cameras.find((entry) => entry.id === used.cameraId)
      : undefined;
    if (!used || !camera) return;
    const distance = Math.max(
      0.1,
      Math.hypot(
        camera.target[0] - camera.transform.position[0],
        camera.target[1] - camera.transform.position[1],
        camera.target[2] - camera.transform.position[2],
      ),
    );
    const direction = new Vector3(0, 0, -1).applyEuler(
      new Euler(...view.rotation),
    );
    const target: [number, number, number] = [
      view.position[0] + direction.x * distance,
      view.position[1] + direction.y * distance,
      view.position[2] + direction.z * distance,
    ];
    const transform: DirectorTransform = {
      position: view.position,
      rotation: view.rotation,
      scale: [1, 1, 1],
    };
    edit((sceneNow) => {
      const held = sceneNow.cameras.find((entry) => entry.id === camera.id);
      if (!held) return sceneNow;
      if (held.keyframes.length === 0) {
        return updateCamera(sceneNow, held.id, { transform, target });
      }
      return updateCamera(sceneNow, held.id, {
        target,
        keyframes: upsertTransformKeyframe(
          held.keyframes,
          snapTime(useDirectorStore.getState().playhead, used.fps),
          transform,
          "smooth",
        ),
      });
    });
  };

  const copyCompiledPrompt = async () => {
    try {
      await navigator.clipboard.writeText(compiledPrompt);
      useAppStore
        .getState()
        .pushToast("success", t("director:cardPanel.promptCopied"));
    } catch (error) {
      notify(
        t("director:cardPanel.copyFailed"),
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  const openDelivery = () => {
    if (delivering) return;
    const current = useDirectorStore.getState().draft;
    if (!current || !activeShotOf(current)) {
      notify(t("director:deliver.noShot"));
      return;
    }
    if (!capture.current) {
      notify(t("director:deliver.noContext"));
      return;
    }
    useDirectorStore.getState().setPlaying(false);
    setDeliveryError(null);
    setDeliverOpen(true);
  };

  /**
   * Writes one shot's frame, and optionally its blocking reference, back to
   * the card and to the shelf.
   *
   * Every step happens against a locked snapshot. The scene is allowed to
   * move while a recording runs — the card is only written once the snapshot
   * still stands, so a picture of one shot can never land on another. Files
   * that were uploaded before that check stay on the shelf, where they are
   * still useful; they are never a partial write of the card.
   */
  const deliverShot = async (options: DirectorDeliveryOptions) => {
    const room = useDirectorStore.getState();
    if (room.gesture) room.commitGesture();
    room.setPlaying(false);
    const current = useDirectorStore.getState().draft;
    const active = current ? activeShotOf(current) : undefined;
    const context = capture.current;
    if (!current || !active) {
      setDeliveryError({ message: t("director:deliver.noShot") });
      return;
    }
    if (!context) {
      setDeliveryError({ message: t("director:deliver.noContext") });
      return;
    }
    if (useProjectStore.getState().saveStatus === "conflicted") {
      setDeliveryError({
        message: t("director:save.conflictBanner"),
        detail: useProjectStore.getState().saveError ?? undefined,
      });
      return;
    }
    const snapshot = {
      sceneId: current.id,
      updatedAt: current.updatedAt,
      shotId: active.id,
      shotName: active.name,
      canvasId: canvas.id,
      nodeId: node.id,
    };
    const uploaded: string[] = [];
    const warnings: string[] = [];
    const control = directorControlMode(options.mode);
    const wantBlocking = options.blocking && !control;
    const modeLabel = t(`director:renderMode.${options.mode}`);
    let stage: "capture" | "record" | "upload" | "update" = "capture";
    const abort = new AbortController();
    deliveryAbort.current = abort;
    setDelivering(true);
    setDeliveryError(null);
    try {
      await useProjectStore.getState().flush();
      abort.signal.throwIfAborted();
      const flushed = useProjectStore.getState();
      if (
        flushed.saveStatus === "conflicted" ||
        flushed.saveStatus === "error"
      ) {
        throw new Error(
          flushed.saveError ??
            t(`director:save.${saveToneOf(flushed.saveStatus)}`),
        );
      }
      const base = `${fileNamePart(current.title)}-${fileNamePart(active.name)}`;
      const framePng = await captureFrame(
        context,
        current,
        active,
        options.mode,
        options.resolution,
        room.playhead,
      );
      abort.signal.throwIfAborted();
      stage = "record";
      let blocking: { change: AssetChange; format: string } | null = null;
      if (wantBlocking) {
        const recording = await recordBlocking(
          context,
          current,
          active,
          options.resolution,
          room.playhead,
          abort.signal,
        );
        abort.signal.throwIfAborted();
        stage = "upload";
        if (options.transcode) {
          try {
            const changed = await assetsApi.transcode(
              new File([recording.blob], `${base}-blocking.webm`, {
                type: recording.mime,
              }),
              { signal: abort.signal },
            );
            blocking = { change: changed, format: "MP4" };
          } catch (error) {
            const said = error instanceof Error ? error.message : String(error);
            warnings.push(
              `${
                isApiError(error, "FFMPEG_UNAVAILABLE")
                  ? t("director:deliver.ffmpegMissing")
                  : t("director:deliver.transcodeFailed")
              }\n${said}`,
            );
          }
        }
        if (!blocking) {
          const changed = await assetsApi.upload(
            new File([recording.blob], `${base}-blocking.webm`, {
              type: recording.mime,
            }),
            { categoryHint: "videos", signal: abort.signal },
          );
          blocking = { change: changed, format: "WebM" };
        }
      }
      if (blocking) {
        uploaded.push(blocking.change.entry.name);
        useProjectStore.getState().integrateAssetEntry(blocking.change.entry, {
          revision: blocking.change.revision,
          updatedAt: blocking.change.updatedAt,
        });
        try {
          const tagged = await assetsApi.patchShelf(blocking.change.entry.id, {
            tags: [
              t("director:deliver.blockingTag"),
              `shot:${active.name}`,
              `scene:${current.title}`,
            ],
            keyword: active.name,
          });
          useProjectStore.getState().integrateAssetEntry(tagged.entry, {
            revision: tagged.revision,
            updatedAt: tagged.updatedAt,
          });
        } catch (error) {
          warnings.push(
            `${t("director:deliver.tagsFailed")}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      stage = "upload";
      abort.signal.throwIfAborted();
      const frame = await assetsApi.upload(
        new File([framePng], `${base}-frame.png`, { type: "image/png" }),
        { categoryHint: "images", signal: abort.signal },
      );
      uploaded.push(frame.entry.name);
      useProjectStore.getState().integrateAssetEntry(frame.entry, {
        revision: frame.revision,
        updatedAt: frame.updatedAt,
      });
      try {
        const tagged = await assetsApi.patchShelf(frame.entry.id, {
          tags: control
            ? [
                t("director:deliver.controlTag"),
                modeLabel,
                `shot:${active.name}`,
                `scene:${current.title}`,
              ]
            : [
                t("director:deliver.frameTag"),
                `shot:${active.name}`,
                `scene:${current.title}`,
              ],
          keyword: active.name,
        });
        useProjectStore.getState().integrateAssetEntry(tagged.entry, {
          revision: tagged.revision,
          updatedAt: tagged.updatedAt,
        });
      } catch (error) {
        warnings.push(
          `${t("director:deliver.tagsFailed")}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      const latest = useDirectorStore.getState().draft;
      const latestShot = latest?.shots.find(
        (shot) => shot.id === snapshot.shotId,
      );
      const projectNow = useProjectStore.getState();
      const latestNode = projectNow.moka?.canvas
        .flatMap((item) => item.nodes)
        .find((item) => item.id === snapshot.nodeId);
      const latestState = (latestNode?.data as DirectorNodeData | undefined)
        ?.director;
      const stillThere =
        latest !== null &&
        latest.id === snapshot.sceneId &&
        latest.updatedAt === snapshot.updatedAt &&
        latest.activeShotId === snapshot.shotId &&
        latest.shots.some((shot) => shot.id === snapshot.shotId) &&
        latestNode !== undefined &&
        latestState !== undefined &&
        latestState.sceneId === snapshot.sceneId;
      if (!stillThere) {
        setDeliveryError({
          message: t("director:deliver.stale"),
          detail: [
            t("director:deliver.staleDetail", {
              shot: latestShot?.name ?? snapshot.shotName,
              time: useDirectorStore.getState().playhead.toFixed(2),
            }),
            uploaded.length > 0 ? t("director:deliver.assetsKept") : "",
            uploaded.join(", "),
          ]
            .filter(Boolean)
            .join("\n"),
        });
        return;
      }

      if (control) {
        // A control pass explains the shot; it is not the look the card hands
        // to the graph, so only the shelf receives it.
        setDeliverOpen(false);
        useAppStore.getState().pushToast(
          "success",
          t("director:deliver.exported", {
            shot: active.name,
            mode: modeLabel,
          }),
          undefined,
          [...warnings, uploaded.join(", ")].filter(Boolean).join("\n"),
        );
        return;
      }

      stage = "update";
      abort.signal.throwIfAborted();
      const freshData = latestNode.data as DirectorNodeData;
      const names = new Map<string, string>();
      for (const entry of Object.values(
        projectNow.moka?.resources ?? {},
      ).flat()) {
        names.set(entry.id, entry.name);
      }
      const directionText = compileDirection(
        current,
        active,
        promptLocale,
        (id) => names.get(id),
      );
      const inverse = execute(t("editor:history.applyDirector"), [
        {
          type: "updateNode",
          canvasId: snapshot.canvasId,
          nodeId: snapshot.nodeId,
          patch: {
            data: {
              ...freshData,
              director: {
                ...freshData.director,
                frameAssetId: frame.entry.id,
                frameShotId: active.id,
                directionText,
                deliveredAt: new Date().toISOString(),
                ...(blocking
                  ? { blockingAssetId: blocking.change.entry.id }
                  : {}),
              },
            },
          },
        },
      ]);
      if (inverse === null) {
        throw new Error(t("editor:stores.changeRejected"));
      }
      await useProjectStore.getState().flush();
      const saveTone = saveToneOf(useProjectStore.getState().saveStatus);
      setDeliverOpen(false);
      useAppStore
        .getState()
        .pushToast(
          "success",
          t("director:deliver.done", { shot: active.name }),
          undefined,
          [
            t("director:deliver.doneFrame"),
            blocking
              ? `${t("director:deliver.doneBlocking")} (${blocking.format})`
              : "",
            ...warnings,
            t(`director:save.${saveTone}`),
            uploaded.join(", "),
          ]
            .filter(Boolean)
            .join("\n"),
        );
    } catch (error) {
      if (
        abort.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        setDeliveryError({
          message: t("director:deliver.cancelled"),
          detail: uploaded.length > 0 ? uploaded.join(", ") : undefined,
        });
        return;
      }
      const said = error instanceof Error ? error.message : String(error);
      const summary =
        stage === "capture"
          ? t("director:deliver.frameFailed")
          : stage === "record"
            ? t("director:deliver.recordFailed")
            : stage === "upload"
              ? t("director:deliver.uploadFailed")
              : t("editor:stores.changeRejected");
      setDeliveryError({
        message: summary,
        detail: [
          said,
          uploaded.length > 0
            ? `${t("director:deliver.assetsKept")} ${uploaded.join(", ")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
      });
    } finally {
      if (deliveryAbort.current === abort) deliveryAbort.current = null;
      setDelivering(false);
    }
  };

  return (
    <main
      aria-label={t("director:page.title")}
      className="director-page"
      data-testid="director-page"
    >
      <DirectorTopBar
        busy={delivering}
        canRedo={future.length > 0}
        canUndo={past.length > 0}
        deliverDisabled={delivering || !captureReady}
        delivering={delivering}
        mode={mode}
        onAddShot={() => {
          let created: string | null = null;
          edit((current) => {
            const result = addShot(current);
            created = result.id;
            return result.scene;
          });
          if (created) useDirectorStore.getState().setPlayhead(0);
        }}
        onBack={() => void leave()}
        onDeliver={openDelivery}
        onMode={(next) => useDirectorStore.getState().setMode(next)}
        onRedo={() => useDirectorStore.getState().redo()}
        onRenderMode={(next) => useDirectorStore.getState().setRenderMode(next)}
        onRetrySave={() => void useProjectStore.getState().flush()}
        onSelectShot={(id) => {
          edit((current) => setActiveShot(current, id));
          useDirectorStore.getState().setPlayhead(0);
        }}
        onUndo={() => useDirectorStore.getState().undo()}
        onOnboarding={() => {
          setOnboarding(0);
          setOnboardingOpen(true);
        }}
        saveLabel={saveLabel}
        saveTone={saveTone}
        scene={scene}
        renderMode={renderMode}
      />

      {saveStatus === "conflicted" && (
        <div className="director-conflict" role="alert">
          <span>{t("director:save.conflictBanner")}</span>
          <button
            className="button"
            onClick={() =>
              void useProjectStore.getState().reload({ discardPending: true })
            }
            type="button"
          >
            {t("director:save.reload")}
          </button>
        </div>
      )}
      {rawSaveError && saveStatus !== "conflicted" && (
        <details className="director-save-error" role="alert">
          <summary>{saveLabel}</summary>
          <pre>{rawSaveError}</pre>
          <button
            className="button"
            onClick={() => void useProjectStore.getState().flush()}
            type="button"
          >
            {t("director:save.retry")}
          </button>
        </details>
      )}

      {!canRender3d(capabilities) ? (
        <section className="director-capability" role="alert">
          <h2>{t("director:capability.title")}</h2>
          <p>{t("director:capability.body")}</p>
          <pre>
            {t("director:capability.reason", {
              reason: capabilities.failure,
            })}
          </pre>
        </section>
      ) : (
        <div className="director-body">
          {leftOpen && (
            <>
              <div
                className="director-pane is-left"
                style={
                  {
                    "--director-pane-width": `${leftWidth}px`,
                  } as CSSProperties
                }
              >
                <StageBoard
                  models={models}
                  onAddCamera={addCameraOf}
                  onAddEnsemble={addEnsembleOf}
                  onAddLight={addLightOf}
                  onAddModel={addModelOf}
                  onAddPerformer={addPerformerOf}
                  onAddProp={addPropOf}
                  onAddSolid={addSolidOf}
                  onDuplicate={duplicateSelected}
                  onRemove={removeSelected}
                  onSelect={(next) =>
                    useDirectorStore.getState().setSelection(next)
                  }
                  onSetPanorama={(plate) => {
                    if (!plate.assetId) return;
                    edit((current) =>
                      updateScene(current, {
                        environment: {
                          mode: "panorama",
                          assetId: plate.assetId,
                          rotationY: 0,
                          exposure: 1,
                          useAsLighting: false,
                          lightingIntensity: 1,
                        },
                      }),
                    );
                  }}
                  onSetPlate={(plate) => {
                    if (!plate.assetId) return;
                    let created: string | null = null;
                    edit((current) => {
                      const result = addPlateObject(
                        current,
                        plate.assetId!,
                        plate.title,
                        plate.nodeId,
                      );
                      created = result.id;
                      return result.scene;
                    });
                    if (created) {
                      useDirectorStore
                        .getState()
                        .setSelection({ kind: "object", id: created });
                    }
                  }}
                  onToggleVisible={toggleVisible}
                  onUploadModel={(file) => void uploadModel(file)}
                  onViewImage={(plate) => {
                    if (plate.assetId) setLightbox(plate.assetId);
                  }}
                  plates={plates}
                  scene={scene}
                  selection={selection}
                />
              </div>
              <div
                aria-label={t("director:board.resize")}
                className="director-resizer"
                onPointerDown={(event) => beginResize("left", event)}
                role="separator"
              />
            </>
          )}
          <div className="director-center">
            <div className="director-stage">
              <StageViewport
                apiRef={viewportApi}
                onBonePreview={onBonePreview}
                onCameraFallback={() => {
                  useDirectorStore.getState().setView("free");
                }}
                onCaptureContext={reportCapture}
                onGestureEnd={() => useDirectorStore.getState().commitGesture()}
                onGestureStart={() =>
                  useDirectorStore.getState().beginGesture()
                }
                onGroundPoint={placeOnGround}
                onModelLoaded={handleModelLoaded}
                guides={{ safeFrames, thirds, centerCross }}
                onPathCancel={() => setPathMode(null)}
                onPathComplete={completePath}
                onSelect={(next) =>
                  useDirectorStore.getState().setSelection(next)
                }
                onTransformPreview={onTransformPreview}
                pathMode={pathMode}
                playhead={playhead}
                renderMode={renderMode}
                scene={scene}
                selection={selection}
                showTracks={mode === "motion"}
                transformMode={transformMode}
                view={view}
              />
              <ViewportDock
                canTransform={selection !== null && view === "free"}
                leftOpen={leftOpen}
                onDolly={(factor) => viewportApi.current?.dolly(factor)}
                onFitAll={() => viewportApi.current?.fitAll()}
                onFocusSelection={() => viewportApi.current?.focusSelection()}
                onResetView={() => viewportApi.current?.resetView()}
                onToggleLeft={() => {
                  const next = !leftOpen;
                  setLeftOpen(next);
                  if (next && window.innerWidth < 700) setRightOpen(false);
                }}
                onToggleMotion={() => {
                  if (mode !== "motion") {
                    useDirectorStore.getState().setMode("motion");
                    setMotionOpen(true);
                  } else {
                    setMotionOpen((held) => !held);
                  }
                }}
                onToggleRight={() => {
                  const next = !rightOpen;
                  setRightOpen(next);
                  if (next && window.innerWidth < 700) setLeftOpen(false);
                }}
                onTransformMode={(next) =>
                  useDirectorStore.getState().setTransformMode(next)
                }
                onView={(next) => useDirectorStore.getState().setView(next)}
                pathMode={pathMode}
                canPathCamera={selection?.kind === "camera" && view === "free"}
                canPathObject={selection?.kind === "object" && view === "free"}
                onPath={setPathMode}
                rightOpen={rightOpen}
                transformMode={transformMode}
                view={view}
              />
              <DirectorOnboarding
                onBack={() => setOnboarding((held) => Math.max(0, held - 1))}
                onFinish={() => {
                  rememberUiPrefs({ directorOnboarding: "done" });
                  setOnboardingOpen(false);
                }}
                onNext={() => setOnboarding((held) => held + 1)}
                onSkip={() => {
                  rememberUiPrefs({ directorOnboarding: "skipped" });
                  setOnboardingOpen(false);
                }}
                open={onboardingOpen}
                step={onboarding}
              />
            </div>
            {mode === "motion" && (
              <BlockingLane
                autoKey={autoKey}
                collapsed={!motionOpen}
                onAddShot={() => {
                  edit((current) => addShot(current).scene);
                  useDirectorStore.getState().setPlayhead(0);
                }}
                onAutoKey={(on) => useDirectorStore.getState().setAutoKey(on)}
                onCollapse={() => setMotionOpen((held) => !held)}
                onDelete={deleteKeyframe}
                onEasing={changeKeyframeEasing}
                onPlayToggle={() =>
                  useDirectorStore.getState().setPlaying(!playing)
                }
                onPlayhead={(time) =>
                  useDirectorStore.getState().setPlayhead(time)
                }
                onRecord={recordNow}
                onSelect={(next) =>
                  useDirectorStore.getState().setSelection(next)
                }
                onShotSelect={(id) => {
                  edit((current) => setActiveShot(current, id));
                  useDirectorStore.getState().setPlayhead(0);
                }}
                playhead={playhead}
                playing={playing}
                scene={scene}
              />
            )}
          </div>
          {rightOpen && (
            <>
              <div
                aria-label={t("director:cardPanel.resize")}
                className="director-resizer"
                onPointerDown={(event) => beginResize("right", event)}
                role="separator"
              />
              <div
                className="director-pane is-right"
                style={
                  {
                    "--director-pane-width": `${rightWidth}px`,
                  } as CSSProperties
                }
              >
                <ShotCard
                  images={images}
                  models={models}
                  onArchetype={changeArchetypeOf}
                  onBone={(id, bone, rotation) =>
                    edit((current) => {
                      const object = current.objects.find(
                        (entry) => entry.id === id,
                      );
                      if (!object) return current;
                      if (rotation) {
                        return applyBoneRotation(
                          current,
                          id,
                          bone,
                          rotation,
                          autoKey,
                          playhead,
                          activeShotOf(current)?.fps ?? 30,
                        );
                      }
                      const overrides = { ...(object.boneOverrides ?? {}) };
                      delete overrides[bone];
                      return updateObject(current, id, {
                        boneOverrides: overrides,
                      });
                    })
                  }
                  onApplyCameraMove={applyCameraMove}
                  onCamera={(id, patch) =>
                    edit((current) => {
                      if (!patch.transform) {
                        return updateCamera(current, id, patch);
                      }
                      const { transform, ...rest } = patch;
                      const next = applyCameraTransform(
                        current,
                        id,
                        transform,
                        autoKey,
                        playhead,
                        activeShotOf(current)?.fps ?? 30,
                      );
                      return Object.keys(rest).length > 0
                        ? updateCamera(next, id, rest)
                        : next;
                    })
                  }
                  onCameraSelect={(shotId, cameraId) =>
                    edit((current) => updateShot(current, shotId, { cameraId }))
                  }
                  onLight={(id, patch) =>
                    edit((current) => updateLight(current, id, patch))
                  }
                  onObject={(id, patch) =>
                    edit((current) => {
                      if (!patch.transform) {
                        return updateObject(current, id, patch);
                      }
                      const { transform, ...rest } = patch;
                      const next = applyObjectTransform(
                        current,
                        id,
                        transform,
                        autoKey,
                        playhead,
                        activeShotOf(current)?.fps ?? 30,
                      );
                      return Object.keys(rest).length > 0
                        ? updateObject(next, id, rest)
                        : next;
                    })
                  }
                  onScene={(patch) =>
                    edit((current) => updateScene(current, patch))
                  }
                  onSelect={(next) =>
                    useDirectorStore.getState().setSelection(next)
                  }
                  onShot={(id, patch) =>
                    edit((current) => updateShot(current, id, patch))
                  }
                  onUseAsPerformer={useAsPerformer}
                  onDuplicateShot={duplicateShotNow}
                  onDeleteShot={deleteShotNow}
                  onAlignCamera={alignCameraToView}
                  compiledPrompt={compiledPrompt}
                  onCopyPrompt={() => void copyCompiledPrompt()}
                  guides={{ safeFrames, thirds, centerCross }}
                  onGuides={(patch) =>
                    useDirectorStore.getState().setGuides(patch)
                  }
                  playhead={playhead}
                  scene={scene}
                  selection={selection}
                />
              </div>
            </>
          )}
        </div>
      )}

      {lowTextureBudget(capabilities) && (
        <p className="director-capability-note" role="status">
          {t("director:capability.lowTexture", {
            size: capabilities.maxTextureSize,
          })}
        </p>
      )}
      {uploading && (
        <p className="director-capability-note" role="status">
          {t("director:models.uploading")}
        </p>
      )}
      {lightbox && (
        <div
          className="dialog-backdrop"
          onClick={() => setLightbox(null)}
          role="presentation"
        >
          <div className="dialog director-lightbox" role="dialog">
            <img alt="" src={assetUrl(lightbox)} />
            <div className="dialog-actions">
              <button
                className="button"
                onClick={() => setLightbox(null)}
                type="button"
              >
                {t("editor:action.close")}
              </button>
            </div>
          </div>
        </div>
      )}
      {deliverOpen && shot && (
        <DirectorDeliverDialog
          busy={delivering}
          canRecord={canRecordCanvas(capabilities)}
          error={deliveryError}
          onClose={() => {
            if (delivering) return;
            setDeliverOpen(false);
            setDeliveryError(null);
          }}
          onCancel={() => deliveryAbort.current?.abort()}
          onDeliver={(options) => void deliverShot(options)}
          recordingReason={capabilities.failure}
          scene={scene}
          shot={shot}
        />
      )}
      {exit && (
        <div className="dialog-backdrop" role="presentation">
          <div aria-modal="true" className="dialog" role="alertdialog">
            <h2>
              {exit === "conflict"
                ? t("director:exit.conflictTitle")
                : t("director:exit.errorTitle")}
            </h2>
            <p>{t("director:exit.body")}</p>
            <pre>{rawSaveError ?? ""}</pre>
            <div className="dialog-actions">
              <button
                className="button"
                onClick={() => setExit(null)}
                type="button"
              >
                {t("director:exit.stay")}
              </button>
              {exit === "conflict" && (
                <button
                  className="button"
                  onClick={() => {
                    void useProjectStore
                      .getState()
                      .reload({ discardPending: true })
                      .then((ok) => {
                        if (ok) setExit(null);
                      });
                  }}
                  type="button"
                >
                  {t("director:save.reload")}
                </button>
              )}
              <button
                className="button is-primary"
                onClick={() => {
                  setExit(null);
                  void useProjectStore
                    .getState()
                    .flush()
                    .then(() => {
                      if (useProjectStore.getState().saveStatus === "saved") {
                        closeDirector();
                      }
                    });
                }}
                type="button"
              >
                {t("director:exit.retry")}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
