import { Module } from "@nestjs/common";
import { DeviceKubernetesEnrollment } from "./enrollment.js";

// Enrollment is shared by device creation and dispatch. Neither needs to import
// the other or depend on the server registering a global dispatch module.
@Module({
  providers: [DeviceKubernetesEnrollment],
  exports: [DeviceKubernetesEnrollment],
})
export class DeviceKubernetesEnrollmentModule {}
