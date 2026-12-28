/* Choreography only: shared, bounded motion for the original native rigs.
 * One continuous cycle returns to the same pose. No synthetic live data. */
export const ORBIT_SECONDS = 10.2;
const clamp = (value) => Math.max(-1, Math.min(1, value));
const peerRanges = [.16,.21,.16];
const peerDepths = [.08,.11,.09];

export function motionPose(elapsed,pointerX=0,pointerY=0) {
  const phase=(elapsed%ORBIT_SECONDS)*(2*Math.PI/ORBIT_SECONDS);
  const reveal=(1-Math.cos(phase))/2;
  return {
    yaw:.26*Math.sin(phase)+clamp(pointerX)*.10,
    tilt:.085*Math.sin(phase+.5)+clamp(pointerY)*.04,
    // Let the two indexed file leaves fan out horizontally at their
    // original heights. The active page never moves relative to its caret.
    leaves:[
      {x:-.24*reveal,z:-.22*reveal,yaw:-.035*reveal},
      {x:-.085*reveal,z:-.095*reveal,yaw:.023*reveal},
    ],
    peers:peerRanges.map((range,i)=>{
      const origin=i*2*Math.PI/3,t=phase*2+origin;
      const lift=(1-Math.cos(t))/2;
      return {
        x:range*(Math.sin(t)-Math.sin(origin)),
        z:peerDepths[i]*(Math.cos(t)-Math.cos(origin)),
        lift:.095*lift,
        shadow:.46-.12*lift,
      };
    }),
  };
}
