# Asset memory audit summary

Generated: 2026-11-30T20:27:18.649Z
Project: D:\HOP TRENDY UNREAL\Unreal Projects\TDA

All sizes are on-disk package bytes (`diskBytes`), not runtime memory. Loaded state
comes from the Asset Registry is_asset_loaded; dependency edges are on-disk references only.

## Totals

- assets scanned: 200
- loaded: 121
- unloaded: 79
- load state unknown: 0
- packages with a measured on-disk size: 200 (0 without)
- on-disk total of measured packages: 200240710 bytes
- reference edges: hard 1558, soft 250, combined 1808 (a dependency can appear in both)

## Classes

- SoundCue: 67
- MetaSoundSource: 29
- Blueprint: 28
- NiagaraSystem: 11
- SoundWave: 7
- StaticMesh: 5
- CharacterAppearance: 4
- TerritoryCollectibleDefinition: 4
- TerritoryAchievementDefinition: 4
- NarrativePhysicalMaterial: 3
- DataTable: 3
- TerritorySubjectDefinition: 3
- ObjectRedirector: 3
- CurveFloat: 2
- Material: 2
- DialogueBlueprint: 2
- TerritoryCinematicLightRigProfile: 2
- LevelSequence: 2
- BP_VehicleSpeedLinesProfile_C: 1
- MaterialParameterCollection: 1
- NiagaraEffectType: 1
- ItemCollection: 1
- TerritorySubjectRegistry: 1
- TerritoryCollectibleSet: 1
- MaterialInstanceConstant: 1
- BP_WheelFXProfile_C: 1
- FoleyAudioBank: 1
- NPCActivityConfiguration: 1
- SMBlueprint: 1
- PlayerDefinition: 1
- NPCDefinition: 1
- TaggedDialogueSet: 1
- TerritoryAchievementSet: 1
- World: 1
- TextureCube: 1
- AnimMontage: 1
- AnimSequence: 1

## Highest fan-in

- /Game/HOPTRENDY/Test — 144
- /Game/HOPTRENDY/Vehicles/FX/Blueprints/BPC_VehicleWheelFX — 11
- /Game/HOPTRENDY/Vehicles/FX/VFX/NET_VehicleWheelFX — 10
- /Game/HOPTRENDY/BPV_Sedan — 10
- /Game/HOPTRENDY/Vehicles/FX/Blueprints/BPC_VehicleSkidMarks — 9
- /Game/HOPTRENDY/Vehicles/FX/Profiles/BP_WheelFXProfile — 7
- /Game/HOPTRENDY/Character/Hashir/NPC_Hashir — 7
- /Game/HOPTRENDY/Camera/Modifier/VehicleSpeedLines/MPC_SpeedLines — 6
- /Game/HOPTRENDY/BP_BPV_Ambulance — 4
- /Game/HOPTRENDY/Cinematics/LightRig/LightRig/DataTable/DT_NarrativeLightRigSkeletons — 3

## Largest on-disk packages

- /Game/HOPTRENDY/Test — 74457667 bytes
- /Game/HOPTRENDY/kloppenheim_06_puresky_8k — 30452826 bytes
- /Game/HOPTRENDY/Audio/HopSpecial/After_the_Last_Siren — 27090273 bytes
- /Game/HOPTRENDY/Audio/HopSpecial/Unity_in_the_Ashes — 20940849 bytes
- /Game/HOPTRENDY/Audio/HopSpecial/Controlled_Advance — 19976839 bytes
- /Game/HOPTRENDY/Assets/RoadsBaked/SM_Bridge1 — 6193408 bytes
- /Game/HOPTRENDY/Vehicles/FX/VFX/NS_Wheel_Snow — 1146086 bytes
- /Game/HOPTRENDY/Vehicles/FX/VFX/NS_Wheel_Gravel — 1146049 bytes
- /Game/HOPTRENDY/Vehicles/FX/VFX/NS_Wheel_Sand — 1062147 bytes
- /Game/HOPTRENDY/Vehicles/FX/VFX/NS_Wheel_Mud — 1057523 bytes

## Candidates (loaded with high fan-in; evidence only, no claim of waste)

- none above the fan-in threshold

## Notes

- none
